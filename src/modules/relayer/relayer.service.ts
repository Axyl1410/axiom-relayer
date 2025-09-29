/* eslint-disable */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ActionType } from '@prisma/client';
import { ethers, isAddress } from 'ethers';
import { BRIDGE_ABI } from '../../blockchain/abi/bridge.abi';
import { AlertingService } from '../../common/services/alerting.service';
import { EventQueueService } from '../../common/services/event-queue.service';
import {
  ErrorCode,
  StructuredLoggerService,
} from '../../common/services/structured-logger.service';
import {
  QueueItem,
  QueueItemType,
  QueueProcessor,
} from '../../common/types/queue.types';
import { PrismaService } from '../../database/prisma/prisma.service';

interface BridgeConfig {
  address: string;
  chainId: number;
  isSourceChain: boolean;
  rpcUrl: string;
  rpcUrls?: string[]; // Multiple RPC endpoints for fallback
  startBlock?: number;
  lastBlock?: number; // Track incremental scan state
  currentRpcIndex?: number; // Track which RPC we're currently using
}

@Injectable()
export class RelayerService
  implements OnModuleInit, OnModuleDestroy, QueueProcessor
{
  private readonly logger = new Logger(RelayerService.name);
  private providers: Record<string, ethers.JsonRpcProvider> = {};
  private contracts: BridgeConfig[] = [];
  private stopped = false;
  private watchdogInterval?: NodeJS.Timeout;
  private scanInterval?: NodeJS.Timeout;
  private repairInterval?: NodeJS.Timeout; // <--- Thêm interval tự động sửa link
  private heartbeatInterval?: NodeJS.Timeout; // <--- Thêm heartbeat monitoring
  private stateLocks = new Map<string, Promise<void>>();
  // Retry buffers for eventual consistency between origin and action events
  private pendingLinkRetryCounts = new Map<string, number>();
  private pendingReverseLinkRetryCounts = new Map<string, number>();
  // Connection health tracking
  private connectionHealth = new Map<
    string,
    {
      lastSuccessfulCall: number;
      consecutiveFailures: number;
      isHealthy: boolean;
      lastBlockNumber?: number;
      lastBlockTimestamp?: number;
      lagWarningCount?: number;
    }
  >();

  // Database I/O optimization tracking
  private dbWriteStats = {
    totalWrites: 0,
    skippedWrites: 0,
    lastReset: Date.now(),
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventQueue: EventQueueService,
    private readonly structuredLogger: StructuredLoggerService,
    private readonly alertingService: AlertingService,
  ) {}

  // Implement QueueProcessor interface
  async process(item: QueueItem): Promise<boolean> {
    const startTime = Date.now();

    try {
      switch (item.type) {
        case QueueItemType.LOCKED_EVENT:
          await this.processLockedEventFromQueue(item.data);
          break;
        case QueueItemType.BURN_INITIATED_EVENT:
          await this.processBurnInitiatedEventFromQueue(item.data);
          break;
        case QueueItemType.ACTION_PROPOSED_EVENT:
          await this.processActionProposedEventFromQueue(item.data);
          break;
        case QueueItemType.ACTION_APPROVED_EVENT:
          await this.processActionApprovedEventFromQueue(item.data);
          break;
        case QueueItemType.ACTION_EXECUTED_EVENT:
          await this.processActionExecutedEventFromQueue(item.data);
          break;
        case QueueItemType.ACTION_CANCELED_EVENT:
          await this.processActionCanceledEventFromQueue(item.data);
          break;
        default:
          this.logger.warn(`Unknown queue item type: ${item.type}`);
          return false;
      }

      const processingTime = Date.now() - startTime;
      this.structuredLogger.logEventProcessing(
        item.type,
        item.data,
        processingTime,
        true,
        undefined,
        { retryAttempt: item.retryCount },
      );

      return true;
    } catch (error) {
      const processingTime = Date.now() - startTime;
      this.structuredLogger.logEventProcessing(
        item.type,
        item.data,
        processingTime,
        false,
        (error as Error).message,
        { retryAttempt: item.retryCount },
      );
      return false;
    }
  }

  // Load lastBlock directly from database for each bridge config
  private async loadLastBlockFromDB(
    bridgeAddress: string,
    chainId: number,
  ): Promise<number | undefined> {
    try {
      const deployment = await this.prisma.bridgeDeployment.findUnique({
        where: {
          bridgeAddress_chainId: {
            bridgeAddress: bridgeAddress.toLowerCase(),
            chainId: chainId,
          },
        },
      });
      return deployment?.lastBlock || undefined;
    } catch (e) {
      this.logger.warn(
        `Failed to load lastBlock for ${bridgeAddress}:${chainId}: ${(e as Error).message}`,
      );
      return undefined;
    }
  }

  // Thread-safe state update with locking
  private async updateLastBlockSafely(cfg: BridgeConfig, newBlock: number) {
    const key = `${cfg.address.toLowerCase()}:${cfg.chainId}`;

    // Wait for any pending update to complete
    if (this.stateLocks.has(key)) {
      await this.stateLocks.get(key);
    }

    const updatePromise = this.doUpdateLastBlock(cfg, newBlock);
    this.stateLocks.set(key, updatePromise);

    try {
      await updatePromise;
    } finally {
      this.stateLocks.delete(key);
    }
  }

  private async doUpdateLastBlock(cfg: BridgeConfig, newBlock: number) {
    // Chỉ ghi database nếu block number thực sự thay đổi
    if (cfg.lastBlock === newBlock) {
      this.dbWriteStats.skippedWrites++;
      this.logger.debug(
        `Skipping database write for ${cfg.address}:${cfg.chainId} - lastBlock unchanged (${newBlock})`,
      );
      return;
    }

    try {
      await this.prisma.bridgeDeployment.upsert({
        where: {
          bridgeAddress_chainId: {
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
          },
        },
        update: {
          lastBlock: newBlock,
          isSourceChain: cfg.isSourceChain,
          updatedAt: new Date(),
        },
        create: {
          id: `${cfg.address.toLowerCase()}:${cfg.chainId}`,
          bridgeAddress: cfg.address.toLowerCase(),
          chainId: cfg.chainId,
          isSourceChain: cfg.isSourceChain,
          lastBlock: newBlock,
        },
      });

      const oldBlock = cfg.lastBlock;
      cfg.lastBlock = newBlock;
      this.dbWriteStats.totalWrites++;

      this.logger.debug(
        `Updated lastBlock for ${cfg.address}:${cfg.chainId}: ${oldBlock} -> ${newBlock}`,
      );
    } catch (e) {
      this.logger.error(
        `Failed to update lastBlock for ${cfg.address}:${cfg.chainId}: ${(e as Error).message}`,
      );
      throw e;
    }
  }

  private async persistStateTooDB() {
    // Chỉ persist khi cần thiết (ví dụ: shutdown)
    // Hàm này được gọi trong onModuleDestroy để đảm bảo state cuối cùng được lưu
    this.logger.debug('Persisting final state to database...');

    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Use atomic transaction for all updates
        await this.prisma.$transaction(async (tx) => {
          for (const cfg of this.contracts) {
            if (cfg.lastBlock !== undefined) {
              await tx.bridgeDeployment.upsert({
                where: {
                  bridgeAddress_chainId: {
                    bridgeAddress: cfg.address.toLowerCase(),
                    chainId: cfg.chainId,
                  },
                },
                update: {
                  lastBlock: cfg.lastBlock,
                  isSourceChain: cfg.isSourceChain,
                  updatedAt: new Date(),
                },
                create: {
                  id: `${cfg.address.toLowerCase()}:${cfg.chainId}`,
                  bridgeAddress: cfg.address.toLowerCase(),
                  chainId: cfg.chainId,
                  isSourceChain: cfg.isSourceChain,
                  lastBlock: cfg.lastBlock,
                },
              });
            }
          }
        });
        this.logger.debug('Final state persisted successfully');
        break; // Success, exit loop
      } catch (e) {
        const msg = (e as Error).message || '';
        if (msg.includes('write conflict') || msg.includes('deadlock')) {
          this.logger.warn(
            `Prisma transaction write conflict/deadlock, retrying (${attempt}/${maxRetries})...`,
          );
          if (attempt === maxRetries) {
            this.logger.error(
              `Failed to persist state to DB after ${maxRetries} attempts: ${msg}`,
            );
            throw e;
          }
          // Optional: exponential backoff
          await new Promise((res) => setTimeout(res, 100 * attempt));
        } else {
          this.logger.error(`Failed to persist state to DB: ${msg}`);
          throw e; // Re-throw to ensure caller knows about the failure
        }
      }
    }
  }

  // ---------------- Helper Normalizers ----------------
  private lc(v: any): string {
    if (v === null || v === undefined) return '';
    return String(v).toLowerCase();
  }
  private lcArr(arr: any[]): string[] {
    return (arr || []).map((x) => this.lc(x));
  }

  async onModuleInit() {
    // Load bridge configs from env (comma-separated lists)
    // BRIDGE_ADDRESSES=0x..,0x.. BRIDGE_CHAIN_IDS=1,137 BRIDGE_IS_SOURCE=1,0 RPC_URLS=url1,url2
    const addresses = (process.env.BRIDGE_ADDRESSES || '')
      .split(',')
      .filter(Boolean);
    const chainIds = (process.env.BRIDGE_CHAIN_IDS || '')
      .split(',')
      .map(Number);
    const sourceFlags = (process.env.BRIDGE_IS_SOURCE || '')
      .split(',')
      .map((v) => v === '1');
    const rpcUrls = (process.env.RPC_URLS || '').split(',').filter(Boolean);
    const startBlocks = (process.env.BRIDGE_START_BLOCKS || '')
      .split(',')
      .map((v) => Number(v) || undefined);

    // Support for fallback RPC URLs (semicolon separated within each comma-separated entry)
    const rpcFallbackUrls = (process.env.RPC_FALLBACK_URLS || '')
      .split(',')
      .map((urls) => urls.split(';').filter(Boolean));

    if (!addresses.length) {
      this.logger.warn('No bridge addresses configured. Set BRIDGE_ADDRESSES.');
      return;
    }
    for (let i = 0; i < addresses.length; i++) {
      const raw = addresses[i].trim();
      if (!isAddress(raw)) {
        this.logger.error(
          `Bridge address index ${i} ('${raw}') is not a valid 0x...40 hex address. ENS names are not supported on this network – please provide a direct address.`,
        );
        continue;
      }

      const primaryRpc = rpcUrls[i] ?? (process.env.RPC_URL || '');
      const fallbackRpcs = rpcFallbackUrls[i] || [];
      const allRpcs = [primaryRpc, ...fallbackRpcs].filter(Boolean);

      const cfg: BridgeConfig = {
        address: raw,
        chainId: chainIds[i] ?? 0,
        isSourceChain: sourceFlags[i] ?? false,
        rpcUrl: primaryRpc,
        rpcUrls: allRpcs,
        startBlock: startBlocks[i],
        currentRpcIndex: 0,
      };
      if (!cfg.rpcUrl) {
        this.logger.error(`Missing RPC URL for bridge index ${i}`);
        continue;
      }
      this.contracts.push(cfg);

      // Load saved lastBlock directly from database
      const lastBlock = await this.loadLastBlockFromDB(
        cfg.address,
        cfg.chainId,
      );
      if (lastBlock !== undefined) {
        cfg.lastBlock = lastBlock;
        this.logger.log(
          `Loaded lastBlock ${lastBlock} for ${cfg.address}:${cfg.chainId}`,
        );
      }

      this.logger.log(
        `Configured ${this.contracts.length} bridge contracts with RPC fallback support`,
      );
    }

    await this.initListeners();

    // Register queue processors
    this.eventQueue.registerProcessor(QueueItemType.LOCKED_EVENT, this);
    this.eventQueue.registerProcessor(QueueItemType.BURN_INITIATED_EVENT, this);
    this.eventQueue.registerProcessor(
      QueueItemType.ACTION_PROPOSED_EVENT,
      this,
    );
    this.eventQueue.registerProcessor(
      QueueItemType.ACTION_APPROVED_EVENT,
      this,
    );
    this.eventQueue.registerProcessor(
      QueueItemType.ACTION_EXECUTED_EVENT,
      this,
    );
    this.eventQueue.registerProcessor(
      QueueItemType.ACTION_CANCELED_EVENT,
      this,
    );

    // Start periodic incremental scanning
    const scanIntervalMs = Number(
      process.env.RELAYER_SCAN_INTERVAL_MS || 15000,
    );
    this.scanInterval = setInterval(
      () =>
        this.incrementalScanTick().catch((err) =>
          this.logger.error('incremental scan', err as any),
        ),
      scanIntervalMs,
    ).unref();

    // start watchdog to refresh lastBlock & health
    const intervalMs = Number(
      process.env.RELAYER_WATCHDOG_INTERVAL_MS || 30000,
    );
    this.watchdogInterval = setInterval(
      () =>
        this.watchdogTick().catch((err) =>
          this.logger.error('watchdog', err as any),
        ),
      intervalMs,
    ).unref();

    // Tự động hóa sửa link action mỗi 10 phút (hoặc cấu hình qua env)
    const repairMs = Number(process.env.RELAYER_REPAIR_INTERVAL_MS || 600000); // 10 phút mặc định
    this.repairInterval = setInterval(
      () =>
        this.repairActionLinks().catch((err) =>
          this.logger.error('auto repairActionLinks', err),
        ),
      repairMs,
    ).unref();

    // Start heartbeat monitoring for connection health
    const heartbeatMs = Number(
      process.env.RELAYER_HEARTBEAT_INTERVAL_MS || 60000,
    ); // 1 phút mặc định
    this.heartbeatInterval = setInterval(
      () =>
        this.heartbeatTick().catch((err) =>
          this.logger.error('heartbeat tick', err),
        ),
      heartbeatMs,
    ).unref();
  }

  async onModuleDestroy() {
    this.logger.log('Relayer service shutting down...');
    this.stopped = true;

    // Stop all intervals first
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval);
      this.watchdogInterval = undefined;
    }
    if (this.scanInterval) {
      clearInterval(this.scanInterval);
      this.scanInterval = undefined;
    }
    if (this.repairInterval) {
      clearInterval(this.repairInterval);
      this.repairInterval = undefined;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }

    // Wait for all pending state updates to complete
    this.logger.log('Waiting for pending state updates to complete...');
    const pendingUpdates = Array.from(this.stateLocks.values());
    if (pendingUpdates.length > 0) {
      await Promise.allSettled(pendingUpdates);
    }

    // Persist final state and wait for completion
    this.logger.log('Persisting final state to database...');
    try {
      await this.persistStateTooDB();
      this.logger.log('State successfully persisted to database');
    } catch (err) {
      this.logger.error('Failed to persist state on destroy:', err);
      throw err; // Re-throw to ensure shutdown fails if state can't be saved
    }

    // Finally destroy providers
    this.logger.log('Destroying RPC providers...');
    Object.values(this.providers).forEach((p) => p.destroy?.());
    this.providers = {};

    this.logger.log('Relayer service shutdown complete');
  }

  private providerKey(cfg: BridgeConfig) {
    return `${cfg.chainId}:${cfg.rpcUrl}`;
  }

  private getProvider(cfg: BridgeConfig) {
    const key = this.providerKey(cfg);
    if (!this.providers[key]) {
      this.createProvider(cfg);
    }
    return this.providers[key];
  }

  private createProvider(cfg: BridgeConfig) {
    const key = this.providerKey(cfg);
    const currentRpcUrl = this.getCurrentRpcUrl(cfg);

    this.logger.debug(
      `Creating provider for ${key} using RPC: ${currentRpcUrl}`,
    );

    // Bind provider to expected chain id to avoid cross-network mismatches
    this.providers[key] = new ethers.JsonRpcProvider(
      currentRpcUrl,
      cfg.chainId,
    );

    // Configure connection settings for better stability
    const pollingMs = Number(process.env.RELAYER_POLLING_INTERVAL_MS || 4000);
    const timeoutMs = Number(process.env.RELAYER_RPC_TIMEOUT_MS || 30000);
    const retryCount = Number(process.env.RELAYER_RPC_RETRY_COUNT || 3);

    try {
      (this.providers[key] as any).pollingInterval = pollingMs;
      // Set timeout for RPC calls
      (this.providers[key] as any).timeout = timeoutMs;
      // Configure retry mechanism
      (this.providers[key] as any).retryCount = retryCount;
    } catch {}

    // Initialize connection health tracking
    this.connectionHealth.set(key, {
      lastSuccessfulCall: Date.now(),
      consecutiveFailures: 0,
      isHealthy: true,
      lastBlockNumber: undefined,
      lastBlockTimestamp: undefined,
      lagWarningCount: 0,
    });
  }

  private getCurrentRpcUrl(cfg: BridgeConfig): string {
    if (!cfg.rpcUrls || cfg.rpcUrls.length === 0) {
      return cfg.rpcUrl;
    }

    const index = cfg.currentRpcIndex || 0;
    return cfg.rpcUrls[index] || cfg.rpcUrl;
  }

  private async switchToNextRpcEndpoint(cfg: BridgeConfig): Promise<boolean> {
    if (!cfg.rpcUrls || cfg.rpcUrls.length <= 1) {
      this.logger.warn(
        `No fallback RPC available for ${cfg.address}:${cfg.chainId}`,
      );
      return false;
    }

    const currentIndex = cfg.currentRpcIndex || 0;
    const nextIndex = (currentIndex + 1) % cfg.rpcUrls.length;

    if (nextIndex === 0) {
      this.logger.warn(
        `All RPC endpoints exhausted for ${cfg.address}:${cfg.chainId}, cycling back to primary`,
      );
    }

    cfg.currentRpcIndex = nextIndex;
    const newRpcUrl = cfg.rpcUrls[nextIndex];

    this.logger.log(
      `Switching RPC for ${cfg.address}:${cfg.chainId} to: ${newRpcUrl} (index: ${nextIndex})`,
    );

    // Destroy old provider and create new one
    const key = this.providerKey(cfg);
    if (this.providers[key]) {
      this.providers[key].destroy?.();
      delete this.providers[key];
    }

    this.createProvider(cfg);

    // Test the new connection
    try {
      const provider = this.getProvider(cfg);
      await provider.getBlockNumber();
      this.logger.log(
        `Successfully switched to new RPC endpoint for ${cfg.address}:${cfg.chainId}`,
      );
      return true;
    } catch (error) {
      this.logger.error(
        `New RPC endpoint also failed for ${cfg.address}:${cfg.chainId}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  private async validateProviderAndContract(
    cfg: BridgeConfig,
  ): Promise<boolean> {
    try {
      const provider = this.getProvider(cfg);
      const net = await provider.getNetwork();
      if (Number(net.chainId) !== Number(cfg.chainId)) {
        this.logger.error(
          `Provider chainId mismatch for ${cfg.rpcUrl}. Expected ${cfg.chainId} but got ${Number(
            net.chainId,
          )}`,
        );
        return false;
      }
      const code = await provider.getCode(cfg.address);
      if (!code || code === '0x') {
        this.logger.error(
          `No contract code at ${cfg.address} on chain ${cfg.chainId}. Check BRIDGE_ADDRESSES and RPC_URLS.`,
        );
        return false;
      }
      return true;
    } catch (e) {
      this.logger.error(
        `validateProviderAndContract failed for ${cfg.address}:${cfg.chainId}: ${(e as Error).message}`,
      );
      return false;
    }
  }

  // Incremental scanning like Validator to catch missed events
  private async incrementalScanTick() {
    if (this.stopped) return;

    for (const cfg of this.contracts) {
      try {
        await this.scanBridgeEvents(cfg);
      } catch (e) {
        this.logger.error(`Incremental scan failed for ${cfg.address}:`, e);
      }
    }

    // Không cần gọi persistStateTooDB() ở đây nữa.
    // Hàm updateLastBlockSafely đã xử lý việc lưu trạng thái
    // khi và chỉ khi có block mới được quét thành công.
    // await this.persistStateTooDB(); // <--- Đã xóa để tối ưu I/O
  }

  private async scanBridgeEvents(cfg: BridgeConfig) {
    const key = this.providerKey(cfg);
    const health = this.connectionHealth.get(key);

    // Skip scanning if connection is unhealthy
    if (health && !health.isHealthy) {
      this.logger.warn(`Skipping scan for ${key} - connection unhealthy`);
      return;
    }

    const provider = this.getProvider(cfg);
    let latest: number;

    try {
      latest = await provider.getBlockNumber();
      await this.updateConnectionHealth(key, true, cfg);
    } catch (e) {
      await this.updateConnectionHealth(key, false, cfg);
      this.logger.error(`Failed to get latest block for ${key}:`, e);
      throw e;
    }

    // Apply confirmation blocks to avoid chain reorgs
    const confirmationBlocks = Number(
      process.env.RELAYER_CONFIRMATION_BLOCKS || 6,
    );
    const confirmedLatest = Math.max(0, latest - confirmationBlocks);

    this.logger.debug(
      `Latest block: ${latest}, Confirmed latest: ${confirmedLatest} (confirmations: ${confirmationBlocks})`,
    );

    const range = Number(process.env.RELAYER_SCAN_RANGE_BLOCKS || 1000);
    const maxChunkSize = Number(process.env.RELAYER_MAX_CHUNK_SIZE || 2000);

    let fromBlock: number;
    if (cfg.lastBlock !== undefined) {
      fromBlock = cfg.lastBlock + 1;
    } else if (cfg.startBlock !== undefined) {
      fromBlock = cfg.startBlock;
    } else {
      fromBlock = Math.max(0, confirmedLatest - range);
    }

    if (fromBlock > confirmedLatest) {
      this.logger.debug(
        `No new confirmed blocks to scan for ${key}: ` +
          `fromBlock=${fromBlock}, confirmedLatest=${confirmedLatest}, ` +
          `lastBlock=${cfg.lastBlock}, latest=${latest}, confirmations=${confirmationBlocks}`,
      );
      return;
    }

    // Chunk large ranges to avoid RPC timeouts
    const totalBlocks = confirmedLatest - fromBlock + 1;
    if (totalBlocks > maxChunkSize) {
      await this.scanBridgeEventsInChunks(
        cfg,
        fromBlock,
        confirmedLatest,
        maxChunkSize,
      );
      return;
    }

    await this.scanBridgeEventsRange(cfg, fromBlock, confirmedLatest);

    // Update lastBlock to confirmed latest
    await this.updateLastBlockSafely(cfg, confirmedLatest);
  }

  // New method to scan events in chunks
  private async scanBridgeEventsInChunks(
    cfg: BridgeConfig,
    fromBlock: number,
    toBlock: number,
    chunkSize: number,
  ) {
    this.logger.log(
      `Scanning ${cfg.address} in chunks: ${fromBlock}-${toBlock} (${toBlock - fromBlock + 1} blocks, chunk size: ${chunkSize})`,
    );

    for (let start = fromBlock; start <= toBlock; start += chunkSize) {
      const end = Math.min(start + chunkSize - 1, toBlock);

      try {
        await this.scanBridgeEventsRange(cfg, start, end);

        // Update progress after each chunk
        await this.updateLastBlockSafely(cfg, end);

        this.logger.debug(`Completed chunk ${start}-${end} for ${cfg.address}`);

        // Small delay between chunks to avoid overwhelming the RPC
        await new Promise((resolve) => setTimeout(resolve, 100));
      } catch (error) {
        this.logger.error(
          `Failed to scan chunk ${start}-${end} for ${cfg.address}:`,
          error,
        );
        throw error;
      }
    }
  }

  // Extract the actual scanning logic
  private async scanBridgeEventsRange(
    cfg: BridgeConfig,
    fromBlock: number,
    toBlock: number,
  ) {
    this.logger.debug(
      `Scanning ${cfg.address} blocks ${fromBlock}-${toBlock} (${toBlock - fromBlock + 1} blocks)`,
    );

    const provider = this.getProvider(cfg);
    const iface = new ethers.Interface(BRIDGE_ABI);

    // Get all event topics we care about
    const eventTopics = [
      'Locked',
      'BurnInitiated',
      'MintExecuted',
      'ReleaseExecuted',
      'ActionProposed',
      'ActionApproved',
      'ActionExecuted',
      'ActionCanceled',
      'TimelockUpdated',
      'EmergencyPause',
      'WrappedTokenDeployed',
      'SignersUpdated',
    ]
      .map((name) => {
        const event = iface.getEvent(name);
        return event ? event.topicHash : null;
      })
      .filter(Boolean) as string[];

    // Batch fetch logs for all events
    const logs = await provider.getLogs({
      address: cfg.address,
      fromBlock,
      toBlock,
      topics: [eventTopics], // Any of these topics
    });

    this.logger.debug(
      `Found ${logs.length} events in range ${fromBlock}-${toBlock} for ${cfg.address}`,
    );

    // Process logs in order
    for (const log of logs) {
      try {
        const parsed = iface.parseLog({
          topics: log.topics as string[],
          data: log.data,
        });

        if (!parsed) continue;

        // Route to appropriate handler
        await this.processScannedEvent(cfg, parsed.name, parsed.args, log);
      } catch (e) {
        this.logger.debug(`Failed to parse log: ${(e as Error).message}`);
      }
    }
  }

  private async processScannedEvent(
    cfg: BridgeConfig,
    eventName: string,
    args: any,
    evt: any,
  ) {
    try {
      switch (eventName) {
        case 'Locked':
          await this.storeLocked(cfg, args, evt);
          break;
        case 'BurnInitiated':
          await this.storeBurnInitiated(cfg, args, evt);
          break;
        case 'MintExecuted':
          await this.storeMintExecuted(cfg, args, evt);
          break;
        case 'ReleaseExecuted':
          await this.storeReleaseExecuted(cfg, args, evt);
          break;
        case 'ActionProposed':
          await this.storeActionProposed(cfg, args, evt);
          break;
        case 'ActionApproved':
          await this.storeActionApproved(cfg, args, evt);
          break;
        case 'ActionExecuted':
          await this.storeActionExecuted(cfg, args, evt);
          break;
        case 'ActionCanceled':
          await this.storeActionCanceled(cfg, args, evt);
          break;
        case 'TimelockUpdated':
          await this.storeTimelockUpdated(cfg, args, evt);
          break;
        case 'EmergencyPause':
          await this.storeEmergencyPause(cfg, args, evt);
          break;
        case 'WrappedTokenDeployed':
          await this.storeWrappedTokenDeployed(cfg, args, evt);
          break;
        case 'SignersUpdated':
          await this.storeSignersUpdated(cfg, args, evt);
          break;
        case 'OwnershipTransferred':
          await this.storeOwnershipTransferred(cfg, args, evt);
          break;
        case 'Paused':
          await this.storePaused(cfg, args, evt);
          break;
        case 'Unpaused':
          await this.storeUnpaused(cfg, args, evt);
          break;
        case 'TokenMappingRegistered':
          await this.storeTokenMappingRegistered(cfg, args, evt);
          break;
        default:
          this.logger.debug(`Unknown event: ${eventName}`);
      }
    } catch (e) {
      this.logger.error(
        `Error processing ${eventName} event: ${(e as Error).message}`,
      );
    }
  }

  private async initListeners() {
    for (const cfg of this.contracts) {
      try {
        const ok = await this.validateProviderAndContract(cfg);
        if (!ok) {
          this.logger.error(
            `Skipping listener init for ${cfg.address}:${cfg.chainId} due to provider/contract validation failure`,
          );
          continue;
        }
        await this.prisma.bridgeDeployment.upsert({
          where: {
            bridgeAddress_chainId: {
              bridgeAddress: cfg.address.toLowerCase(),
              chainId: cfg.chainId,
            },
          },
          update: {},
          create: {
            id: `${cfg.address.toLowerCase()}:${cfg.chainId}`,
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
            isSourceChain: cfg.isSourceChain,
          },
        });
        if (cfg.startBlock !== undefined) {
          await this.backfillContract(cfg);
        }
        await this.attachLive(cfg);
      } catch (e) {
        this.logger.error(`Init listener failed for ${cfg.address}`, e as any);
      }
    }
  }

  // Backfill historical events from startBlock to latest
  private async backfillContract(cfg: BridgeConfig) {
    try {
      const deployment = await this.prisma.bridgeDeployment.findUnique({
        where: {
          bridgeAddress_chainId: {
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
          },
        },
      });
      const provider = this.getProvider(cfg);
      const latest = await provider.getBlockNumber();
      const fromBase = deployment?.lastBlock
        ? deployment.lastBlock + 1
        : cfg.startBlock!;
      if (fromBase > latest) return;
      const iface = new ethers.Interface(BRIDGE_ABI);
      const chunk = Number(process.env.BACKFILL_BLOCK_CHUNK || 1500);
      this.logger.log(
        `Backfill ${cfg.address} chain ${cfg.chainId} from ${fromBase} -> ${latest}`,
      );
      for (let from = fromBase; from <= latest; from += chunk + 1) {
        const to = Math.min(from + chunk, latest);
        for (const frag of BRIDGE_ABI) {
          const sigName = frag.split('(')[0].split(' ').pop() as string;
          const ev = iface.getEvent(sigName);
          if (!ev) continue;
          const topic = ev.topicHash;
          try {
            const logs = await this.getLogsWithRetry(provider, {
              address: cfg.address,
              fromBlock: from,
              toBlock: to,
              topics: [topic],
            });
            for (const log of logs) {
              try {
                const parsed = iface.parseLog(log);
                if (!parsed) continue;
                await this.handleParsedEvent(
                  cfg,
                  parsed.name,
                  parsed.args,
                  log,
                );
              } catch (err) {
                this.logger.error('Backfill single log failed', err as any);
              }
            }
          } catch (err) {
            this.logger.error(
              `Backfill query failed blocks ${from}-${to}`,
              err as any,
            );
          }
        }
        await this.updateLastBlockSafely(cfg, to);
      }
    } catch (e) {
      this.logger.error('Backfill failed', e as any);
    }
  }

  private async getLogsWithRetry(
    provider: ethers.JsonRpcProvider,
    filter: any,
    retries = 3,
    delayMs = 1000,
  ): Promise<ethers.Log[]> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await provider.getLogs(filter);
      } catch (e) {
        if (attempt === retries) throw e;
        await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
      }
    }
    return [];
  }

  // Compute deterministic actionId off-chain replicating BridgeIdLib.actionId(uint8,bytes32)
  private computeActionId(t: number, originId: string): string {
    try {
      const prefix = ethers.id('ACTION'); // bytes32

      // Ensure originId is properly formatted as bytes32 (64 hex chars + 0x prefix)
      let normalizedOriginId: string;
      if (originId.startsWith('0x')) {
        // Remove 0x prefix, pad to 64 chars, then add back 0x
        const hex = originId.slice(2).padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      } else {
        // Assume it's hex without prefix, pad to 64 chars, add 0x
        const hex = originId.padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      }

      // Validate the result is proper bytes32 format
      if (normalizedOriginId.length !== 66) {
        throw new Error(`Invalid bytes32 format: ${normalizedOriginId}`);
      }

      // solidityPacked with types bytes32,uint8,bytes32
      const id = ethers.keccak256(
        ethers.solidityPacked(
          ['bytes32', 'uint8', 'bytes32'],
          [prefix, t, normalizedOriginId],
        ),
      );
      const result = id.toLowerCase();
      this.logger.debug(
        `computeActionId: type=${t}, originId=${originId} -> normalized=${normalizedOriginId} -> actionId=${result}`,
      );
      return result;
    } catch (e) {
      this.logger.error(
        `computeActionId failed: type=${t}, originId=${originId}`,
        e as any,
      );
      return '';
    }
  }

  private async handleParsedEvent(
    cfg: BridgeConfig,
    name: string,
    args: any,
    log: ethers.Log,
  ) {
    // Create a pseudo evt object to reuse store logic
    // Dedup: skip if this txHash:logIndex already processed
    const compositeId = `${log.transactionHash}:${log.index}`;
    const exists = await this.prisma.processedLog
      .findUnique({ where: { id: compositeId } })
      .catch(() => undefined);
    if (exists) return; // already handled
    const evt = {
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    } as any;
    try {
      await this.prisma.processedLog.create({
        data: {
          id: compositeId,
          bridgeAddress: cfg.address.toLowerCase(),
          chainId: cfg.chainId,
          txHash: log.transactionHash,
          logIndex: log.index,
          blockNumber: log.blockNumber,
        },
      });
    } catch {}
    switch (name) {
      case 'Locked':
        return this.storeLocked(cfg, args, evt);
      case 'BurnInitiated':
        return this.storeBurnInitiated(cfg, args, evt);
      case 'MintExecuted':
        return this.storeMintExecuted(cfg, args, evt);
      case 'ReleaseExecuted':
        return this.storeReleaseExecuted(cfg, args, evt);
      case 'ActionProposed':
        return this.storeActionProposed(cfg, args, evt);
      case 'ActionApproved':
        return this.storeActionApproved(cfg, args, evt);
      case 'ActionExecuted':
        return this.storeActionExecuted(cfg, args, evt);
      case 'ActionCanceled':
        return this.storeActionCanceled(cfg, args, evt);
      case 'TimelockUpdated':
        return this.storeTimelockUpdated(cfg, args, evt);
      case 'EmergencyPause':
        return this.storeEmergencyPause(cfg, args, evt);
      case 'WrappedTokenDeployed':
        return this.storeWrappedTokenDeployed(cfg, args, evt);
      case 'SignersUpdated':
        return this.storeSignersUpdated(cfg, args, evt);
      default:
        return;
    }
  }

  private async attachLive(cfg: BridgeConfig) {
    const provider = this.getProvider(cfg);
    const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, provider);
    const handler = async (eventName: string, args: any[]) => {
      const evt = args[args.length - 1];
      await this.handleParsedEvent(cfg, eventName, args, evt);
      // update lastBlock safely
      if (evt?.blockNumber !== undefined) {
        await this.updateLastBlockSafely(cfg, evt.blockNumber).catch((err) => {
          this.logger.warn(
            `Failed to update lastBlock for live event: ${err.message}`,
          );
        });
      }
    };
    // Defensive: remove existing listeners if any to avoid duplicate handlers after reconnection
    contract.removeAllListeners?.();
    contract.on('Locked', (...a) => handler('Locked', a));
    contract.on('BurnInitiated', (...a) => handler('BurnInitiated', a));
    contract.on('MintExecuted', (...a) => handler('MintExecuted', a));
    contract.on('ReleaseExecuted', (...a) => handler('ReleaseExecuted', a));
    contract.on('ActionProposed', (...a) => handler('ActionProposed', a));
    contract.on('ActionApproved', (...a) => handler('ActionApproved', a));
    contract.on('ActionExecuted', (...a) => handler('ActionExecuted', a));
    contract.on('ActionCanceled', (...a) => handler('ActionCanceled', a));
    contract.on('TimelockUpdated', (...a) => handler('TimelockUpdated', a));
    contract.on('EmergencyPause', (...a) => handler('EmergencyPause', a));
    contract.on('WrappedTokenDeployed', (...a) =>
      handler('WrappedTokenDeployed', a),
    );
    contract.on('SignersUpdated', (...a) => handler('SignersUpdated', a));
  }

  // Store helpers (shared by live and backfill)
  private async storeLocked(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [depositId, token, from, to, amount, sourceChainId, targetChainId] =
        args;
      // Derive expected actionId for MINT action (actionType=0)
      const depositIdLc = this.lc(depositId);
      const expectedActionId = this.computeActionId(0, depositIdLc);
      await this.prisma.lockedEvent.upsert({
        where: { depositId: depositIdLc },
        update: {},
        create: {
          id: depositIdLc,
          depositId: depositIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          token: this.lc(token),
          from: this.lc(from),
          to: this.lc(to),
          amount: String(amount),
          sourceChainId: Number(sourceChainId),
          targetChainId: Number(targetChainId),
          expectedActionId,
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: new Date(),
        } as any,
      });
      // Attempt to update related Action if proposed after we processed this origin
      if (expectedActionId) {
        const linked = await this.linkOriginToAction(
          expectedActionId,
          depositIdLc,
        );
        if (!linked) {
          await this.scheduleLinkRetry('origin', expectedActionId, depositIdLc);
        }
      }
    } catch (e) {
      this.logger.error('Locked store failed', e as any);
    }
  }
  private async storeBurnInitiated(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [
        burnId,
        wrappedToken,
        from,
        to,
        amount,
        sourceChainId,
        targetChainId,
      ] = args;
      // Derive expected actionId for RELEASE action (actionType=1)
      const burnIdLc = this.lc(burnId);
      const expectedActionId = this.computeActionId(1, burnIdLc);
      await this.prisma.burnInitiatedEvent.upsert({
        where: { burnId: burnIdLc },
        update: {},
        create: {
          id: burnIdLc,
          burnId: burnIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          wrappedToken: this.lc(wrappedToken),
          from: this.lc(from),
          to: this.lc(to),
          amount: String(amount),
          sourceChainId: Number(sourceChainId),
          targetChainId: Number(targetChainId),
          expectedActionId,
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: new Date(),
        } as any,
      });
      if (expectedActionId) {
        const linked = await this.linkOriginToAction(
          expectedActionId,
          burnIdLc,
        );
        if (!linked) {
          await this.scheduleLinkRetry('origin', expectedActionId, burnIdLc);
        }
      }
    } catch (e) {
      this.logger.error('BurnInitiated store failed', e as any);
    }
  }
  private async storeMintExecuted(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [depositId, token, to, amount] = args;
      const depositIdLc = this.lc(depositId);
      await this.prisma.mintExecutedEvent.upsert({
        where: { depositId: depositIdLc },
        update: {},
        create: {
          id: depositIdLc,
          depositId: depositIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          token: this.lc(token),
          to: this.lc(to),
          amount: String(amount),
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: new Date(),
        } as any,
      });
    } catch (e) {
      this.logger.error('MintExecuted store failed', e as any);
    }
  }
  private async storeReleaseExecuted(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [burnId, token, to, amount] = args;
      const burnIdLc = this.lc(burnId);
      await this.prisma.releaseExecutedEvent.upsert({
        where: { burnId: burnIdLc },
        update: {},
        create: {
          id: burnIdLc,
          burnId: burnIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          token: this.lc(token),
          to: this.lc(to),
          amount: String(amount),
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: new Date(),
        } as any,
      });
    } catch (e) {
      this.logger.error('ReleaseExecuted store failed', e as any);
    }
  }
  private async storeActionProposed(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [actionId, actionType, token, to, amount] = args;
      const actionIdLc = this.lc(actionId);
      const createdAt = new Date();
      await this.prisma.actionProposedEvent.upsert({
        where: { actionId: actionIdLc },
        update: {},
        create: {
          id: actionIdLc,
          actionId: actionIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          actionType:
            Number(actionType) === 0 ? ActionType.MINT : ActionType.RELEASE,
          token: this.lc(token),
          to: this.lc(to),
          amount: String(amount),
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: createdAt,
        } as any,
      });
      await this.prisma.action.upsert({
        where: { actionId: actionIdLc },
        update: {},
        create: {
          id: actionIdLc,
          actionId: actionIdLc,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          actionType:
            Number(actionType) === 0 ? ActionType.MINT : ActionType.RELEASE,
          token: this.lc(token),
          to: this.lc(to),
          amount: String(amount),
          sourceChainId: 0,
          targetChainId: 0,
          createdAt,
        },
      });
      // Try linking this action to an origin event if its expectedActionId matches
      const linked = await this.reverseLinkAction(actionIdLc);
      if (!linked) {
        await this.scheduleLinkRetry('action', actionIdLc);
      }
    } catch (e) {
      this.logger.error('ActionProposed store failed', e as any);
    }
  }
  private async storeActionApproved(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [actionId, signer, approvals, threshold] = args;
      const actionIdLc = this.lc(actionId);
      const signerLc = this.lc(signer);
      const approvalId = `${actionIdLc}:${signerLc}:${evt?.transactionHash || ''}`;
      await this.prisma.actionApprovedEvent
        .create({
          data: {
            id: approvalId,
            actionId: actionIdLc,
            bridgeAddress: this.lc(cfg.address),
            chainId: cfg.chainId,
            signer: signerLc,
            approvals: Number(approvals),
            threshold: Number(threshold),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined); // ignore duplicates
      // Update action approvals; if action missing, log (should not happen normally) instead of silently swallowing.
      try {
        await this.prisma.action.update({
          where: { actionId: actionIdLc },
          data: { approvals: Number(approvals), threshold: Number(threshold) },
        });
      } catch (e) {
        // Fallback: reconstruct from chain if ActionProposed handler lost race with this approval log (async listeners)
        try {
          const provider = this.getProvider(cfg);
          const contract = new ethers.Contract(
            cfg.address,
            BRIDGE_ABI,
            provider,
          );
          const onChain = await contract.actions(actionId);
          // createdAt != 0 implies action exists
          if (onChain && Number(onChain.createdAt || onChain[3]) !== 0) {
            const amount = onChain.amount ?? onChain[0];
            const sourceChainId = Number(
              onChain.sourceChainId ?? onChain[1] ?? 0,
            );
            const targetChainId = Number(
              onChain.targetChainId ?? onChain[2] ?? 0,
            );
            const createdAtRaw = Number(onChain.createdAt ?? onChain[3]);
            const token = (onChain.token ?? onChain[4]) as string;
            const to = (onChain.to ?? onChain[5]) as string;
            const actionTypeNum = Number(onChain.actionType ?? onChain[7] ?? 0);
            const executed = Boolean(onChain.executed ?? onChain[8]);
            const canceled = Boolean(onChain.canceled ?? onChain[9]);

            // Validate data before creating action
            if (
              createdAtRaw <= 0 ||
              createdAtRaw > Date.now() / 1000 + 86400 || // max 1 day in future
              sourceChainId <= 0 ||
              targetChainId <= 0 ||
              sourceChainId > 999999 ||
              targetChainId > 999999
            ) {
              this.logger.warn(
                `storeActionApproved: invalid data for ${actionIdLc} - createdAt=${createdAtRaw}, source=${sourceChainId}, target=${targetChainId}`,
              );
              return;
            }

            const createdAt = new Date(createdAtRaw * 1000);
            await this.prisma.action.upsert({
              where: { actionId: actionIdLc },
              update: {
                approvals: Number(approvals),
                threshold: Number(threshold),
                executed,
                canceled,
              },
              create: {
                id: actionIdLc,
                actionId: actionIdLc,
                bridgeAddress: this.lc(cfg.address),
                chainId: cfg.chainId,
                actionType:
                  actionTypeNum === 0 ? ActionType.MINT : ActionType.RELEASE,
                token: this.lc(token),
                to: this.lc(to),
                amount: String(amount),
                sourceChainId: sourceChainId || 0,
                targetChainId: targetChainId || 0,
                createdAt,
                executed,
                canceled,
                approvals: Number(approvals),
                threshold: Number(threshold),
              },
            });
            this.logger.warn(
              `storeActionApproved: reconstructed missing action ${actionIdLc} from chain`,
            );
          } else {
            this.logger.warn(
              `storeActionApproved: action record missing & on-chain struct empty ${actionIdLc}`,
            );
          }
        } catch (recErr) {
          this.logger.warn(
            `storeActionApproved: reconstruction failed for ${actionIdLc} ${(recErr as Error).message}`,
          );
        }
      }
      // Verify write; if mismatch, force second attempt (rare race)
      try {
        const act = await this.prisma.action.findUnique({
          where: { actionId: actionIdLc },
          select: { approvals: true, threshold: true },
        });
        if (
          act &&
          (act.approvals !== Number(approvals) ||
            act.threshold !== Number(threshold))
        ) {
          await this.prisma.action.update({
            where: { actionId: actionIdLc },
            data: {
              approvals: Number(approvals),
              threshold: Number(threshold),
            },
          });
          this.logger.debug(
            `storeActionApproved: corrected approvals mismatch ${actionIdLc} -> ${approvals}/${threshold}`,
          );
        }
      } catch (e) {
        this.logger.debug(
          `storeActionApproved: verification step failed for ${actionIdLc} ${(e as Error).message}`,
        );
      }
    } catch (e) {
      this.logger.error('ActionApproved store failed', e as any);
    }
  }

  // Attempt to link an origin deposit/burn to an existing action
  private async linkOriginToAction(expectedActionId: string, originId: string) {
    try {
      const action = await this.prisma.action.findUnique({
        where: { actionId: this.lc(expectedActionId) },
      });
      if (!action) {
        this.logger.debug(
          `linkOriginToAction: action not found ${expectedActionId}`,
        );
        return false;
      }

      // Fill originId and attempt to update chain ids if we can infer from origin event
      let sourceChainId: number | undefined;
      let targetChainId: number | undefined;
      const lock = await this.prisma.lockedEvent.findUnique({
        where: { depositId: this.lc(originId) },
      });
      if (lock) {
        sourceChainId = lock.sourceChainId;
        targetChainId = lock.targetChainId;
        this.logger.debug(
          `linkOriginToAction: found lock for ${originId}, chains: ${sourceChainId}->${targetChainId}`,
        );
      }
      const burn = await this.prisma.burnInitiatedEvent.findUnique({
        where: { burnId: this.lc(originId) },
      });
      if (burn) {
        sourceChainId = burn.sourceChainId;
        targetChainId = burn.targetChainId;
        this.logger.debug(
          `linkOriginToAction: found burn for ${originId}, chains: ${sourceChainId}->${targetChainId}`,
        );
      }

      if (!lock && !burn) {
        this.logger.warn(`linkOriginToAction: no origin found for ${originId}`);
        return false;
      }

      await this.prisma.action.update({
        where: { actionId: this.lc(expectedActionId) },
        data: {
          originId: this.lc(originId),
          ...(sourceChainId !== undefined ? { sourceChainId } : {}),
          ...(targetChainId !== undefined ? { targetChainId } : {}),
        },
      });

      this.logger.debug(
        `linkOriginToAction: linked ${expectedActionId} to origin ${originId}`,
      );
      return true;
    } catch (e) {
      this.logger.error('linkOriginToAction failed', e as any);
      return false;
    }
  }

  // When an action arrives, see if any origins predict this actionId and link
  private async reverseLinkAction(actionId: string) {
    try {
      // search both locked and burn initiated events where expectedActionId == actionId
      const [lock, burn] = await Promise.all([
        this.prisma.lockedEvent.findFirst({
          where: { expectedActionId: this.lc(actionId) },
        }),
        this.prisma.burnInitiatedEvent.findFirst({
          where: { expectedActionId: this.lc(actionId) },
        }),
      ]);
      const origin = lock?.depositId || burn?.burnId;
      if (!origin) {
        this.logger.debug(
          `reverseLinkAction: no origin found for action ${actionId}`,
        );
        return false;
      }
      const sourceChainId = lock?.sourceChainId ?? burn?.sourceChainId;
      const targetChainId = lock?.targetChainId ?? burn?.targetChainId;

      this.logger.debug(
        `reverseLinkAction: linking action ${actionId} to origin ${origin}, chains: ${sourceChainId}->${targetChainId}`,
      );

      await this.prisma.action.update({
        where: { actionId: this.lc(actionId) },
        data: {
          originId: this.lc(origin),
          ...(sourceChainId !== undefined ? { sourceChainId } : {}),
          ...(targetChainId !== undefined ? { targetChainId } : {}),
        },
      });

      this.logger.debug(
        `reverseLinkAction: successfully linked ${actionId} to origin ${origin}`,
      );
      return true;
    } catch (e) {
      this.logger.error('reverseLinkAction failed', e as any);
      return false;
    }
  }

  private async scheduleLinkRetry(
    kind: 'origin' | 'action',
    actionId: string,
    originId?: string,
    reason?: string,
  ) {
    const key = kind === 'origin' ? `${actionId}:${originId}` : actionId;
    const counterMap =
      kind === 'origin'
        ? this.pendingLinkRetryCounts
        : this.pendingReverseLinkRetryCounts;
    const attempt = (counterMap.get(key) || 0) + 1;
    const max = Number(process.env.LINK_RETRY_MAX_ATTEMPTS || 10); // Increased default

    if (attempt > max) {
      this.structuredLogger.logRetryExhausted(
        kind,
        actionId,
        originId,
        attempt - 1,
        reason,
        {
          bridgeAddress: this.contracts[0]?.address,
          chainId: this.contracts[0]?.chainId,
        },
      );

      // Send alert for retry exhaustion
      await this.alertingService.alertLinkRetryExhausted(
        kind,
        actionId,
        originId,
        attempt - 1,
      );

      counterMap.delete(key);
      return;
    }

    counterMap.set(key, attempt);
    const baseDelay = Number(process.env.LINK_RETRY_BASE_DELAY_MS || 2000); // Increased default
    const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), 60000); // Increased max delay

    this.structuredLogger.logRetryScheduled(
      kind,
      actionId,
      originId,
      attempt,
      max,
      delay,
      reason,
      {
        bridgeAddress: this.contracts[0]?.address,
        chainId: this.contracts[0]?.chainId,
      },
    );

    setTimeout(async () => {
      try {
        let linked = false;
        let retryReason = reason;

        if (kind === 'origin' && originId) {
          linked = await this.linkOriginToAction(actionId, originId);
          if (!linked) {
            retryReason = 'Origin to action link still failed';
          }
        } else {
          linked = await this.reverseLinkAction(actionId);
          if (!linked) {
            retryReason = 'Reverse action link still failed';
          }
        }

        if (linked) {
          counterMap.delete(key);
          this.structuredLogger.logLinkAttempt(
            kind,
            actionId,
            originId,
            true,
            'Retry successful',
          );
          return;
        }

        // schedule next retry
        await this.scheduleLinkRetry(kind, actionId, originId, retryReason);
      } catch (e) {
        const errorMessage = (e as Error).message;
        this.structuredLogger.debug(
          `Retry attempt failed for ${kind} link ${key}: ${errorMessage}`,
          {
            actionId,
            originId,
            retryAttempt: attempt,
            errorCode: this.structuredLogger.inferErrorCode
              ? this.structuredLogger.inferErrorCode(errorMessage)
              : undefined,
          },
        );
        await this.scheduleLinkRetry(kind, actionId, originId, errorMessage);
      }
    }, delay).unref?.();
  }
  private async storeActionExecuted(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [actionIdRaw] = args;
      const actionId = this.lc(actionIdRaw);
      await this.prisma.actionExecutedEvent.upsert({
        where: { actionId },
        update: {},
        create: {
          id: actionId,
          actionId,
          bridgeAddress: this.lc(cfg.address),
          chainId: cfg.chainId,
          blockNumber: evt?.blockNumber,
          txHash: evt?.transactionHash,
          logIndex: evt?.logIndex,
          timestamp: new Date(),
        } as any,
      });
      await this.prisma.action
        .update({
          where: { actionId },
          data: { executed: true, executedAt: new Date() },
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('ActionExecuted store failed', e as any);
    }
  }
  private async storeActionCanceled(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [actionIdRaw, caller] = args;
      const actionId = this.lc(actionIdRaw);
      await this.prisma.actionCanceledEvent
        .upsert({
          where: { actionId },
          update: {},
          create: {
            id: actionId,
            actionId,
            bridgeAddress: this.lc(cfg.address),
            chainId: cfg.chainId,
            caller: this.lc(caller),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined);
      await this.prisma.action
        .update({
          where: { actionId },
          data: { canceled: true, canceledAt: new Date() },
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('ActionCanceled store failed', e as any);
    }
  }
  private async storeTimelockUpdated(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [seconds] = args;
      await this.prisma.timelockUpdatedEvent
        .create({
          data: {
            id: `${evt?.transactionHash || ''}:${evt?.logIndex || 0}`,
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
            seconds: Number(seconds),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('TimelockUpdated store failed', e as any);
    }
  }
  private async storeEmergencyPause(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [paused] = args;
      await this.prisma.emergencyPauseEvent
        .create({
          data: {
            id: `${evt?.transactionHash || ''}:${evt?.logIndex || 0}`,
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
            paused: Boolean(paused),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('EmergencyPause store failed', e as any);
    }
  }
  private async storeWrappedTokenDeployed(
    cfg: BridgeConfig,
    args: any,
    evt: any,
  ) {
    try {
      const [originalToken, wrappedToken, name, symbol, decimals] = args;
      await this.prisma.wrappedTokenDeployedEvent
        .create({
          data: {
            id: `${evt?.transactionHash || ''}:${evt?.logIndex || 0}`,
            bridgeAddress: this.lc(cfg.address),
            chainId: cfg.chainId,
            originalToken: this.lc(originalToken),
            wrappedToken: this.lc(wrappedToken),
            name: String(name),
            symbol: String(symbol),
            decimals: Number(decimals),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('WrappedTokenDeployed store failed', e as any);
    }
  }
  private async storeSignersUpdated(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [signers, threshold] = args;
      await this.prisma.signersUpdatedEvent
        .create({
          data: {
            id: `${evt?.transactionHash || ''}:${evt?.logIndex || 0}`,
            bridgeAddress: this.lc(cfg.address),
            chainId: cfg.chainId,
            signers: this.lcArr(signers || []),
            threshold: Number(threshold),
            blockNumber: evt?.blockNumber,
            txHash: evt?.transactionHash,
            logIndex: evt?.logIndex,
            timestamp: new Date(),
          } as any,
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error('SignersUpdated store failed', e as any);
    }
  }

  private async storeOwnershipTransferred(
    cfg: BridgeConfig,
    args: any,
    evt: any,
  ) {
    try {
      const [previousOwner, newOwner] = args;
      this.logger.log(
        `OwnershipTransferred: ${previousOwner} -> ${newOwner} on ${cfg.address}:${cfg.chainId}`,
      );
      // Note: No database model for this event yet, just logging
    } catch (e) {
      this.logger.error('OwnershipTransferred store failed', e as any);
    }
  }

  private async storePaused(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [account] = args;
      this.logger.log(
        `Paused by account: ${account} on ${cfg.address}:${cfg.chainId}`,
      );
      // Note: No database model for this event yet, just logging
    } catch (e) {
      this.logger.error('Paused store failed', e as any);
    }
  }

  private async storeUnpaused(cfg: BridgeConfig, args: any, evt: any) {
    try {
      const [account] = args;
      this.logger.log(
        `Unpaused by account: ${account} on ${cfg.address}:${cfg.chainId}`,
      );
      // Note: No database model for this event yet, just logging
    } catch (e) {
      this.logger.error('Unpaused store failed', e as any);
    }
  }

  private async storeTokenMappingRegistered(
    cfg: BridgeConfig,
    args: any,
    evt: any,
  ) {
    try {
      const [wrapped, original] = args;
      this.logger.log(
        `TokenMappingRegistered: wrapped=${wrapped}, original=${original} on ${cfg.address}:${cfg.chainId}`,
      );
      // Note: No database model for this event yet, just logging
    } catch (e) {
      this.logger.error('TokenMappingRegistered store failed', e as any);
    }
  }

  async pendingActions(limit = 50) {
    return this.prisma.action.findMany({
      where: { executed: false, canceled: false },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  async pendingActionsPaged(skip = 0, take = 50) {
    return this.prisma.action.findMany({
      where: { executed: false, canceled: false },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    });
  }

  async health() {
    const deployments = await this.prisma.bridgeDeployment.findMany();

    // Add connection health information
    const connectionStatus = Array.from(this.connectionHealth.entries()).map(
      ([key, health]) => ({
        key,
        isHealthy: health.isHealthy,
        lastSuccessfulCall: new Date(health.lastSuccessfulCall).toISOString(),
        consecutiveFailures: health.consecutiveFailures,
        timeSinceLastCall: Date.now() - health.lastSuccessfulCall,
      }),
    );

    return {
      deployments,
      count: deployments.length,
      connections: connectionStatus,
      overallHealth: connectionStatus.every((conn) => conn.isHealthy),
    };
  }

  async getAction(id: string) {
    return this.prisma.action.findUnique({ where: { actionId: this.lc(id) } });
  }

  async getApprovals(id: string) {
    return this.prisma.actionApprovedEvent.findMany({
      where: { actionId: this.lc(id) },
      orderBy: { timestamp: 'asc' },
    });
  }

  async getDeposit(id: string) {
    return this.prisma.lockedEvent.findUnique({
      where: { depositId: this.lc(id) },
    });
  }

  async getBurn(id: string) {
    return this.prisma.burnInitiatedEvent.findUnique({
      where: { burnId: this.lc(id) },
    });
  }

  async stats() {
    const [pending, executed, canceled] = await Promise.all([
      // pending excludes canceled & executed
      this.prisma.action.count({
        where: { executed: false, canceled: false } as any,
      }),
      this.prisma.action.count({ where: { executed: true } }),
      this.prisma.action.count({ where: { canceled: true } as any }),
    ]);
    const latestSigners = await this.prisma.signersUpdatedEvent.findMany({
      orderBy: { blockNumber: 'desc' },
      take: 1,
    });
    return {
      pendingActions: pending,
      executedActions: executed,
      canceledActions: canceled,
      currentSigners: latestSigners[0]?.signers,
      threshold: latestSigners[0]?.threshold,
    };
  }

  async getFullAction(id: string) {
    const actionIdLc = this.lc(id);
    const action = await this.prisma.action.findUnique({
      where: { actionId: actionIdLc },
    });
    if (!action) return null;
    let origin: any = null;
    if (action.originId) {
      origin =
        (await this.prisma.lockedEvent.findUnique({
          where: { depositId: action.originId },
        })) ||
        (await this.prisma.burnInitiatedEvent.findUnique({
          where: { burnId: action.originId },
        }));
    } else {
      origin =
        (await this.prisma.lockedEvent.findFirst({
          where: { expectedActionId: actionIdLc },
        })) ||
        (await this.prisma.burnInitiatedEvent.findFirst({
          where: { expectedActionId: actionIdLc },
        }));
    }
    const approvals = await this.prisma.actionApprovedEvent.findMany({
      where: { actionId: actionIdLc },
      orderBy: { timestamp: 'asc' },
    });
    const execution = await this.prisma.actionExecutedEvent.findUnique({
      where: { actionId: actionIdLc },
    });
    const canceled = (action as any).canceled === true;
    const status = action.executed
      ? 'EXECUTED'
      : canceled
        ? 'CANCELED'
        : action.approvals >= (action.threshold || Number.MAX_SAFE_INTEGER)
          ? 'READY'
          : 'PENDING';
    return { action, origin, approvals, execution, status };
  }

  // Resolve wrapped <-> original mapping
  async resolveTokenMapping(params: {
    bridgeAddress?: string;
    chainId?: number;
    wrapped?: string;
    original?: string;
  }) {
    const bridgeAddress = params.bridgeAddress
      ? this.lc(params.bridgeAddress)
      : undefined;
    const chainId = params.chainId;
    const wrapped = params.wrapped ? this.lc(params.wrapped) : undefined;
    const original = params.original ? this.lc(params.original) : undefined;

    // find latest mapping by blockNumber descending
    const where: any = {};
    if (bridgeAddress) where.bridgeAddress = bridgeAddress;
    if (chainId !== undefined) where.chainId = chainId;
    if (wrapped) where.wrappedToken = wrapped;
    if (original) where.originalToken = original;

    const rec = await this.prisma.wrappedTokenDeployedEvent.findFirst({
      where,
      orderBy: { blockNumber: 'desc' },
    });
    if (!rec) return { mapping: null };
    return {
      mapping: {
        originalToken: rec.originalToken,
        wrappedToken: rec.wrappedToken,
        name: rec.name,
        symbol: rec.symbol,
        decimals: rec.decimals,
        bridgeAddress: rec.bridgeAddress,
        chainId: rec.chainId,
      },
    };
  }

  // Debug helper to verify actionId computation
  debugComputeActionId(type: number, originId: string) {
    const computed = this.computeActionId(type, originId);
    return {
      type,
      originId,
      computedActionId: computed,
      prefix: ethers.id('ACTION'),
    };
  }

  // Function to re-link actions that may have failed due to actionId computation issues
  async repairActionLinks() {
    try {
      this.logger.log('Starting action link repair process...');

      // Check connection health before starting repair
      const unhealthyConnections = Array.from(this.connectionHealth.entries())
        .filter(([_, health]) => !health.isHealthy)
        .map(([key, _]) => key);

      if (unhealthyConnections.length > 0) {
        this.logger.warn(
          `Skipping repair due to unhealthy connections: ${unhealthyConnections.join(', ')}`,
        );
        return {
          totalUnlinked: 0,
          repaired: 0,
          failed: 0,
          skipped: true,
          reason: 'Unhealthy connections detected',
        };
      }

      // Find actions without originId
      const unlinkedActions = await this.prisma.action.findMany({
        where: {
          originId: null,
        },
      });

      this.logger.log(`Found ${unlinkedActions.length} unlinked actions`);

      let repairedCount = 0;
      for (const action of unlinkedActions) {
        try {
          // Try reverse linking with current actionId
          await this.reverseLinkAction(action.actionId);

          // Check if it was successfully linked
          const updated = await this.prisma.action.findUnique({
            where: { actionId: action.actionId },
          });

          if (updated?.originId) {
            repairedCount++;
            this.logger.log(
              `Repaired action ${action.actionId} -> origin ${updated.originId}`,
            );
          }
        } catch (e) {
          this.logger.warn(
            `Failed to repair action ${action.actionId}: ${(e as Error).message}`,
          );
        }
      }

      this.logger.log(
        `Repair completed: ${repairedCount}/${unlinkedActions.length} actions repaired`,
      );

      return {
        totalUnlinked: unlinkedActions.length,
        repaired: repairedCount,
        failed: unlinkedActions.length - repairedCount,
        skipped: false,
      };
    } catch (e) {
      this.logger.error(`repairActionLinks failed: ${(e as Error).message}`);
      throw e;
    }
  }

  // Function to regenerate expectedActionId for all origin events
  async regenerateExpectedActionIds() {
    try {
      this.logger.log('Starting expectedActionId regeneration...');

      // Regenerate for LockedEvents
      const lockedEvents = await this.prisma.lockedEvent.findMany();
      let lockedUpdated = 0;

      for (const event of lockedEvents) {
        const newExpectedActionId = this.computeActionId(0, event.depositId);
        if (
          newExpectedActionId &&
          newExpectedActionId !== event.expectedActionId
        ) {
          await this.prisma.lockedEvent.update({
            where: { depositId: event.depositId },
            data: { expectedActionId: newExpectedActionId },
          });
          lockedUpdated++;
          this.logger.debug(
            `Updated LockedEvent ${event.depositId}: ${event.expectedActionId} -> ${newExpectedActionId}`,
          );
        }
      }

      // Regenerate for BurnInitiatedEvents
      const burnEvents = await this.prisma.burnInitiatedEvent.findMany();
      let burnUpdated = 0;

      for (const event of burnEvents) {
        const newExpectedActionId = this.computeActionId(1, event.burnId);
        if (
          newExpectedActionId &&
          newExpectedActionId !== event.expectedActionId
        ) {
          await this.prisma.burnInitiatedEvent.update({
            where: { burnId: event.burnId },
            data: { expectedActionId: newExpectedActionId },
          });
          burnUpdated++;
          this.logger.debug(
            `Updated BurnInitiatedEvent ${event.burnId}: ${event.expectedActionId} -> ${newExpectedActionId}`,
          );
        }
      }

      this.logger.log(
        `Regeneration completed: ${lockedUpdated} locked events, ${burnUpdated} burn events updated`,
      );

      // After regenerating, try to repair links again
      const repairResult = await this.repairActionLinks();

      return {
        lockedEventsUpdated: lockedUpdated,
        burnEventsUpdated: burnUpdated,
        repairResult,
      };
    } catch (e) {
      this.logger.error(
        `regenerateExpectedActionIds failed: ${(e as Error).message}`,
      );
      throw e;
    }
  }
  async testActionIdConsistency(type: number, originId: string) {
    const localActionId = this.computeActionId(type, originId);

    try {
      // Test with first available contract
      const cfg = this.contracts[0];
      if (!cfg) {
        this.logger.error('No bridge contract configured for testing');
        return { error: 'No bridge contract configured' };
      }

      const provider = this.getProvider(cfg);
      const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, provider);

      // Normalize originId to bytes32 format for contract call (same as computeActionId)
      let normalizedOriginId: string;
      if (originId.startsWith('0x')) {
        const hex = originId.slice(2).padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      } else {
        const hex = originId.padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      }

      // Call smart contract viewActionId function
      const contractActionId = await contract.viewActionId(
        type,
        normalizedOriginId,
      );

      const result = {
        type,
        originalOriginId: originId,
        normalizedOriginId,
        localActionId: localActionId.toLowerCase(),
        contractActionId: contractActionId.toLowerCase(),
        match: localActionId.toLowerCase() === contractActionId.toLowerCase(),
        bridgeAddress: cfg.address,
        chainId: cfg.chainId,
      };

      this.logger.log(
        `ActionId test result: ${JSON.stringify(result, null, 2)}`,
      );
      return result;
    } catch (e) {
      this.logger.error(
        `testActionIdConsistency failed: ${(e as Error).message}`,
      );
      return {
        type,
        originId,
        localActionId,
        error: (e as Error).message,
      };
    }
  }

  private async watchdogTick() {
    for (const cfg of this.contracts) {
      const key = this.providerKey(cfg);
      try {
        const provider = this.getProvider(cfg);
        // Chỉ cần gọi getBlockNumber để kiểm tra kết nối, không cần lưu lại giá trị
        await provider.getBlockNumber();
        // Nếu thành công, cập nhật trạng thái sức khỏe
        await this.updateConnectionHealth(key, true, cfg);
      } catch (e) {
        this.logger.error(`Watchdog health check failed for ${key}:`, e as any);
        await this.updateConnectionHealth(key, false, cfg);

        // Logic làm mới provider khi có lỗi vẫn giữ nguyên
        try {
          this.providers[key]?.destroy?.();
          delete this.providers[key];
          await this.validateProviderAndContract(cfg);
          await this.attachLive(cfg);
          this.logger.warn(
            `watchdogTick: provider refreshed for ${cfg.address}:${cfg.chainId}`,
          );
        } catch (e2) {
          this.logger.error(
            `watchdogTick: provider refresh failed for ${cfg.address}:${cfg.chainId}: ${(e2 as Error).message}`,
          );
        }
      }
    }
  }

  // New method for connection health monitoring with RPC fallback
  private async updateConnectionHealth(
    key: string,
    success: boolean,
    cfg?: BridgeConfig,
  ) {
    const health = this.connectionHealth.get(key) || {
      lastSuccessfulCall: Date.now(),
      consecutiveFailures: 0,
      isHealthy: true,
    };

    if (success) {
      health.lastSuccessfulCall = Date.now();
      health.consecutiveFailures = 0;
      health.isHealthy = true;

      // Check for RPC lag if we have block number info
      if (cfg) {
        await this.checkRpcLag(key, cfg, health);
      }
    } else {
      health.consecutiveFailures++;
      const maxFailures = Number(
        process.env.RELAYER_MAX_CONSECUTIVE_FAILURES || 5,
      );
      const shouldTryFallback =
        health.consecutiveFailures >= Math.floor(maxFailures / 2);

      // Try switching RPC endpoint if we have fallbacks and failures are mounting
      if (shouldTryFallback && cfg && cfg.rpcUrls && cfg.rpcUrls.length > 1) {
        this.logger.warn(
          `Attempting RPC fallback for ${key} after ${health.consecutiveFailures} failures`,
        );

        const switchedSuccessfully = await this.switchToNextRpcEndpoint(cfg);
        if (switchedSuccessfully) {
          // Reset health tracking for new endpoint
          health.consecutiveFailures = 0;
          health.lastSuccessfulCall = Date.now();
          health.isHealthy = true;
          this.logger.log(`RPC fallback successful for ${key}`);
        }
      }

      health.isHealthy = health.consecutiveFailures < maxFailures;

      if (!health.isHealthy) {
        this.logger.warn(
          `Connection unhealthy for ${key}: ${health.consecutiveFailures} consecutive failures`,
        );

        // Send alert for unhealthy connection
        await this.alertingService.alertConnectionUnhealthy(
          key,
          health.consecutiveFailures,
          new Date(health.lastSuccessfulCall),
        );
      }
    }

    this.connectionHealth.set(key, health);
  }

  // Check if RPC is lagging behind compared to external sources
  private async checkRpcLag(key: string, cfg: BridgeConfig, health: any) {
    try {
      const provider = this.getProvider(cfg);
      const currentBlock = await provider.getBlockNumber();
      const currentTime = Date.now();

      // Update health tracking
      health.lastBlockNumber = currentBlock;
      health.lastBlockTimestamp = currentTime;

      // Check lag against external source (if configured)
      const externalRpcUrl = process.env.EXTERNAL_RPC_FOR_LAG_CHECK;
      if (externalRpcUrl && externalRpcUrl !== this.getCurrentRpcUrl(cfg)) {
        try {
          const externalProvider = new ethers.JsonRpcProvider(
            externalRpcUrl,
            cfg.chainId,
          );
          const externalBlock = await externalProvider.getBlockNumber();

          const blockLag = Math.max(0, externalBlock - currentBlock);
          const maxAllowedLag = Number(process.env.RELAYER_MAX_BLOCK_LAG || 10);

          if (blockLag > maxAllowedLag) {
            health.lagWarningCount = (health.lagWarningCount || 0) + 1;

            this.logger.warn(
              `RPC lag detected for ${key}: ${blockLag} blocks behind (current: ${currentBlock}, external: ${externalBlock})`,
            );

            // Send alert if lag persists
            if (health.lagWarningCount >= 3) {
              await this.alertingService.sendAlert({
                type: 'RPC_LAG' as any,
                title: 'RPC Lag Detected',
                message: `RPC endpoint ${key} is ${blockLag} blocks behind`,
                severity: 'MEDIUM' as any,
                metadata: {
                  key,
                  currentBlock,
                  externalBlock,
                  blockLag,
                  chainId: cfg.chainId,
                  rpcUrl: this.getCurrentRpcUrl(cfg),
                },
              });
              health.lagWarningCount = 0; // Reset counter after alert
            }
          } else {
            health.lagWarningCount = 0; // Reset if lag is acceptable
          }

          externalProvider.destroy?.();
        } catch (error) {
          this.logger.debug(
            `Failed to check RPC lag against external source: ${(error as Error).message}`,
          );
        }
      }
    } catch (error) {
      this.logger.debug(
        `Failed to check RPC lag for ${key}: ${(error as Error).message}`,
      );
    }
  }

  // Log database I/O optimization stats
  private logDatabaseStats() {
    const now = Date.now();
    const timeSinceReset = now - this.dbWriteStats.lastReset;
    const hoursSinceReset = timeSinceReset / (1000 * 60 * 60);

    if (hoursSinceReset >= 1) {
      // Log stats every hour
      const totalAttempts =
        this.dbWriteStats.totalWrites + this.dbWriteStats.skippedWrites;
      const optimizationRate =
        totalAttempts > 0
          ? ((this.dbWriteStats.skippedWrites / totalAttempts) * 100).toFixed(1)
          : '0.0';

      this.logger.log(
        `Database I/O Optimization Stats (last ${hoursSinceReset.toFixed(1)}h): ` +
          `Total writes: ${this.dbWriteStats.totalWrites}, ` +
          `Skipped writes: ${this.dbWriteStats.skippedWrites}, ` +
          `Optimization rate: ${optimizationRate}%`,
      );

      // Reset stats
      this.dbWriteStats.totalWrites = 0;
      this.dbWriteStats.skippedWrites = 0;
      this.dbWriteStats.lastReset = now;
    }
  }

  // Check and fix stuck state where lastBlock > confirmedLatest
  async checkAndFixStuckState() {
    const results: Array<{
      address: string;
      chainId: number;
      oldLastBlock?: number;
      newLastBlock?: number;
      lastBlock?: number | undefined;
      confirmedLatest?: number;
      error?: string;
      fixed: boolean;
    }> = [];

    for (const cfg of this.contracts) {
      try {
        const provider = this.getProvider(cfg);
        const latest = await provider.getBlockNumber();
        const confirmationBlocks = Number(
          process.env.RELAYER_CONFIRMATION_BLOCKS || 6,
        );
        const confirmedLatest = Math.max(0, latest - confirmationBlocks);

        if (cfg.lastBlock && cfg.lastBlock > confirmedLatest) {
          this.logger.warn(
            `Detected stuck state for ${cfg.address}:${cfg.chainId}: ` +
              `lastBlock=${cfg.lastBlock} > confirmedLatest=${confirmedLatest}`,
          );

          // Reset lastBlock to confirmedLatest to unstick
          const oldLastBlock = cfg.lastBlock;
          cfg.lastBlock = confirmedLatest;

          // Update database
          await this.doUpdateLastBlock(cfg, confirmedLatest);

          results.push({
            address: cfg.address,
            chainId: cfg.chainId,
            oldLastBlock,
            newLastBlock: confirmedLatest,
            fixed: true,
          });

          this.logger.log(
            `Fixed stuck state for ${cfg.address}:${cfg.chainId}: ` +
              `${oldLastBlock} -> ${confirmedLatest}`,
          );
        } else {
          results.push({
            address: cfg.address,
            chainId: cfg.chainId,
            lastBlock: cfg.lastBlock,
            confirmedLatest,
            fixed: false,
          });
        }
      } catch (error) {
        this.logger.error(
          `Failed to check stuck state for ${cfg.address}:${cfg.chainId}:`,
          error,
        );
        results.push({
          address: cfg.address,
          chainId: cfg.chainId,
          error: (error as Error).message,
          fixed: false,
        });
      }
    }

    return {
      timestamp: new Date().toISOString(),
      results,
      totalChecked: this.contracts.length,
      totalFixed: results.filter((r) => r.fixed).length,
    };
  }

  // Get database I/O optimization stats
  getDatabaseIoStats() {
    const now = Date.now();
    const timeSinceReset = now - this.dbWriteStats.lastReset;
    const hoursSinceReset = timeSinceReset / (1000 * 60 * 60);
    const totalAttempts =
      this.dbWriteStats.totalWrites + this.dbWriteStats.skippedWrites;
    const optimizationRate =
      totalAttempts > 0
        ? (this.dbWriteStats.skippedWrites / totalAttempts) * 100
        : 0;

    return {
      totalWrites: this.dbWriteStats.totalWrites,
      skippedWrites: this.dbWriteStats.skippedWrites,
      totalAttempts,
      optimizationRate: Number(optimizationRate.toFixed(2)),
      timeSinceReset: Math.round(timeSinceReset / 1000), // seconds
      hoursSinceReset: Number(hoursSinceReset.toFixed(2)),
      timestamp: new Date().toISOString(),
    };
  }

  // New method for heartbeat monitoring
  private async heartbeatTick() {
    if (this.stopped) return;

    // Log database optimization stats
    this.logDatabaseStats();

    // Check for stuck state every 10 minutes (6 heartbeats * 10 minutes = 60 minutes)
    const now = Date.now();
    const lastStuckCheck = (this as any).lastStuckStateCheck || 0;
    const stuckCheckInterval = 10 * 60 * 1000; // 10 minutes

    if (now - lastStuckCheck > stuckCheckInterval) {
      try {
        const stuckResult = await this.checkAndFixStuckState();
        if (stuckResult.totalFixed > 0) {
          this.logger.warn(
            `Heartbeat: Fixed ${stuckResult.totalFixed} stuck contracts during health check`,
          );
        }
        (this as any).lastStuckStateCheck = now;
      } catch (error) {
        this.logger.error('Heartbeat: Failed to check stuck state:', error);
      }
    }

    for (const cfg of this.contracts) {
      const key = this.providerKey(cfg);
      const health = this.connectionHealth.get(key);

      if (!health) continue;

      // Check if connection has been idle too long
      const idleTimeout = Number(process.env.RELAYER_IDLE_TIMEOUT_MS || 300000); // 5 phút
      const timeSinceLastCall = Date.now() - health.lastSuccessfulCall;

      if (timeSinceLastCall > idleTimeout) {
        this.logger.warn(
          `Connection idle for ${key}, performing health check...`,
        );

        try {
          const provider = this.getProvider(cfg);
          await provider.getBlockNumber();
          await this.updateConnectionHealth(key, true, cfg);
          this.logger.debug(`Health check passed for ${key}`);
        } catch (e) {
          await this.updateConnectionHealth(key, false, cfg);
          this.logger.error(`Health check failed for ${key}:`, e);

          // Force provider refresh if health check fails
          await this.refreshProvider(cfg);
        }
      }
    }
  }

  // New method to refresh provider connection
  private async refreshProvider(cfg: BridgeConfig) {
    try {
      const key = this.providerKey(cfg);
      this.logger.log(`Refreshing provider for ${key}...`);

      // Destroy existing provider
      this.providers[key]?.destroy?.();
      delete this.providers[key];

      // Reset connection health
      this.connectionHealth.delete(key);

      // Recreate provider
      await this.validateProviderAndContract(cfg);
      await this.attachLive(cfg);

      this.logger.log(`Provider refreshed successfully for ${key}`);
    } catch (e) {
      this.logger.error(
        `Failed to refresh provider for ${cfg.address}:${cfg.chainId}:`,
        e,
      );
    }
  }

  // New methods for improved debugging and monitoring

  async getUnlinkedActions(limit: number = 100) {
    try {
      const unlinkedActions = await this.prisma.action.findMany({
        where: {
          originId: null,
          executed: false,
          canceled: false,
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          actionId: true,
          actionType: true,
          token: true,
          to: true,
          amount: true,
          bridgeAddress: true,
          chainId: true,
          createdAt: true,
          approvals: true,
          threshold: true,
        },
      });

      // Try to find potential origins for each unlinked action
      const enrichedActions = await Promise.all(
        unlinkedActions.map(async (action) => {
          const potentialOrigins = await this.findPotentialOrigins(
            action.actionId,
          );
          return {
            ...action,
            potentialOrigins,
            possibleReasons: this.analyzeLinkFailureReasons(
              action,
              potentialOrigins,
            ),
          };
        }),
      );

      return {
        total: unlinkedActions.length,
        actions: enrichedActions,
        summary: this.generateUnlinkedActionsSummary(enrichedActions),
      };
    } catch (error) {
      this.structuredLogger.error('Failed to get unlinked actions', {
        errorCode: ErrorCode.DATABASE_ERROR,
      });
      throw error;
    }
  }

  async getLinkStatus() {
    try {
      const [
        totalActions,
        linkedActions,
        unlinkedActions,
        lockedCount,
        burnCount,
        orphanedOrigins,
      ] = await Promise.all([
        this.prisma.action.count(),
        this.prisma.action.count({ where: { originId: { not: null } } }),
        this.prisma.action.count({
          where: {
            originId: null,
            executed: false,
            canceled: false,
          },
        }),
        this.prisma.lockedEvent.count(),
        this.prisma.burnInitiatedEvent.count(),
        this.getOrphanedOriginsCount(),
      ]);

      const totalOrigins = lockedCount + burnCount;

      const linkRate =
        totalActions > 0 ? (linkedActions / totalActions) * 100 : 0;

      return {
        totalActions,
        linkedActions,
        unlinkedActions,
        linkRate: Math.round(linkRate * 100) / 100,
        totalOrigins,
        orphanedOrigins,
        retryQueues: {
          pendingOriginRetries: this.pendingLinkRetryCounts.size,
          pendingActionRetries: this.pendingReverseLinkRetryCounts.size,
        },
        queueStatus: this.eventQueue.getQueueStatus(),
      };
    } catch (error) {
      this.structuredLogger.error('Failed to get link status', {
        errorCode: ErrorCode.DATABASE_ERROR,
      });
      throw error;
    }
  }

  private async findPotentialOrigins(actionId: string) {
    const [lockEvents, burnEvents] = await Promise.all([
      this.prisma.lockedEvent.findMany({
        where: { expectedActionId: this.lc(actionId) },
        select: {
          depositId: true,
          expectedActionId: true,
          bridgeAddress: true,
          chainId: true,
          sourceChainId: true,
          targetChainId: true,
          timestamp: true,
        },
      }),
      this.prisma.burnInitiatedEvent.findMany({
        where: { expectedActionId: this.lc(actionId) },
        select: {
          burnId: true,
          expectedActionId: true,
          bridgeAddress: true,
          chainId: true,
          sourceChainId: true,
          targetChainId: true,
          timestamp: true,
        },
      }),
    ]);

    return {
      lockEvents,
      burnEvents,
      total: lockEvents.length + burnEvents.length,
    };
  }

  private analyzeLinkFailureReasons(
    action: any,
    potentialOrigins: any,
  ): string[] {
    const reasons: string[] = [];

    if (potentialOrigins.total === 0) {
      reasons.push('No matching origin events found');

      // Check if there might be actionId computation issues
      reasons.push('Possible actionId computation mismatch');
    } else if (potentialOrigins.total > 1) {
      reasons.push(
        `Multiple potential origins found (${potentialOrigins.total})`,
      );
    } else {
      // Single potential origin but not linked
      reasons.push('Origin found but linking failed');
      reasons.push('Possible database constraint or timing issue');
    }

    return reasons;
  }

  private generateUnlinkedActionsSummary(actions: any[]) {
    const byActionType = actions.reduce((acc, action) => {
      acc[action.actionType] = (acc[action.actionType] || 0) + 1;
      return acc;
    }, {});

    const byChain = actions.reduce((acc, action) => {
      acc[action.chainId] = (acc[action.chainId] || 0) + 1;
      return acc;
    }, {});

    const withPotentialOrigins = actions.filter(
      (a) => a.potentialOrigins.total > 0,
    ).length;
    const withoutOrigins = actions.length - withPotentialOrigins;

    return {
      byActionType,
      byChain,
      withPotentialOrigins,
      withoutOrigins,
      avgAge:
        actions.length > 0
          ? Math.round(
              (Date.now() -
                actions.reduce((sum, a) => sum + a.createdAt.getTime(), 0) /
                  actions.length) /
                (1000 * 60),
            )
          : 0,
    };
  }

  private async getOrphanedOriginsCount(): Promise<number> {
    const [orphanedLocks, orphanedBurns] = await Promise.all([
      this.prisma.lockedEvent.count({
        where: {
          expectedActionId: { not: null },
          NOT: {
            expectedActionId: {
              in: await this.prisma.action
                .findMany({
                  select: { actionId: true },
                })
                .then((actions) => actions.map((a) => a.actionId)),
            },
          },
        },
      }),
      this.prisma.burnInitiatedEvent.count({
        where: {
          expectedActionId: { not: null },
          NOT: {
            expectedActionId: {
              in: await this.prisma.action
                .findMany({
                  select: { actionId: true },
                })
                .then((actions) => actions.map((a) => a.actionId)),
            },
          },
        },
      }),
    ]);

    return orphanedLocks + orphanedBurns;
  }

  // Queue processing methods
  private async processLockedEventFromQueue(data: any) {
    return this.storeLocked(data.cfg, data.args, data.evt);
  }

  private async processBurnInitiatedEventFromQueue(data: any) {
    return this.storeBurnInitiated(data.cfg, data.args, data.evt);
  }

  private async processActionProposedEventFromQueue(data: any) {
    return this.storeActionProposed(data.cfg, data.args, data.evt);
  }

  private async processActionApprovedEventFromQueue(data: any) {
    return this.storeActionApproved(data.cfg, data.args, data.evt);
  }

  private async processActionExecutedEventFromQueue(data: any) {
    return this.storeActionExecuted(data.cfg, data.args, data.evt);
  }

  private async processActionCanceledEventFromQueue(data: any) {
    return this.storeActionCanceled(data.cfg, data.args, data.evt);
  }
}
