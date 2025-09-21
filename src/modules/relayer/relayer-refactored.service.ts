import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ethers, isAddress } from 'ethers';
import { BRIDGE_ABI } from '../../blockchain/abi/bridge.abi';
import { PrismaService } from '../../database/prisma/prisma.service';
import { BridgeConfig } from '../../common/types/bridge.types';
import {
  ConnectionManagerService,
  EventStorageService,
  EventScannerService,
  EventProcessorService,
  ActionLinkerService,
  HealthMonitoringService,
} from '../../common/services';

@Injectable()
export class RelayerRefactoredService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RelayerRefactoredService.name);
  private contracts: BridgeConfig[] = [];
  private stopped = false;
  private watchdogInterval?: NodeJS.Timeout;
  private scanInterval?: NodeJS.Timeout;
  private repairInterval?: NodeJS.Timeout;
  private stateLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectionManager: ConnectionManagerService,
    private readonly eventStorage: EventStorageService,
    private readonly eventScanner: EventScannerService,
    private readonly eventProcessor: EventProcessorService,
    private readonly actionLinker: ActionLinkerService,
    private readonly healthMonitoring: HealthMonitoringService
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadBridgeConfigs();
    await this.initListeners();
    this.startPeriodicTasks();
    
    this.logger.log('Relayer service initialized with refactored architecture');
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Relayer service shutting down...');
    this.stopped = true;

    // Stop all intervals
    this.stopPeriodicTasks();

    // Wait for pending state updates
    await this.waitForPendingUpdates();

    // Persist final state
    await this.persistFinalState();

    // Cleanup connections
    this.connectionManager.destroy();

    this.logger.log('Relayer service shutdown complete');
  }

  /**
   * Load bridge configurations from environment
   */
  private async loadBridgeConfigs(): Promise<void> {
    const addresses = (process.env.BRIDGE_ADDRESSES || '').split(',').filter(Boolean);
    const chainIds = (process.env.BRIDGE_CHAIN_IDS || '').split(',').map(Number);
    const sourceFlags = (process.env.BRIDGE_IS_SOURCE || '').split(',').map((v) => v === '1');
    const rpcUrls = (process.env.RPC_URLS || '').split(',').filter(Boolean);
    const startBlocks = (process.env.BRIDGE_START_BLOCKS || '')
      .split(',')
      .map((v) => Number(v) || undefined);

    if (!addresses.length) {
      this.logger.warn('No bridge addresses configured. Set BRIDGE_ADDRESSES.');
      return;
    }

    for (let i = 0; i < addresses.length; i++) {
      const raw = addresses[i].trim();
      if (!isAddress(raw)) {
        this.logger.error(
          `Bridge address index ${i} ('${raw}') is not a valid address`
        );
        continue;
      }

      const cfg: BridgeConfig = {
        address: raw,
        chainId: chainIds[i] ?? 0,
        isSourceChain: sourceFlags[i] ?? false,
        rpcUrl: rpcUrls[i] ?? (process.env.RPC_URL || ''),
        startBlock: startBlocks[i],
      };

      if (!cfg.rpcUrl) {
        this.logger.error(`Missing RPC URL for bridge index ${i}`);
        continue;
      }

      this.contracts.push(cfg);

      // Load saved lastBlock from database
      const lastBlock = await this.loadLastBlockFromDB(cfg.address, cfg.chainId);
      if (lastBlock !== undefined) {
        cfg.lastBlock = lastBlock;
        this.logger.log(
          `Loaded lastBlock ${lastBlock} for ${cfg.address}:${cfg.chainId}`
        );
      }
    }
  }

  /**
   * Initialize event listeners for all contracts
   */
  private async initListeners(): Promise<void> {
    for (const cfg of this.contracts) {
      try {
        const isValid = await this.connectionManager.validateProviderAndContract(cfg);
        if (!isValid) {
          this.logger.error(
            `Skipping listener init for ${cfg.address}:${cfg.chainId} due to validation failure`
          );
          continue;
        }

        await this.upsertBridgeDeployment(cfg);

        if (cfg.startBlock !== undefined) {
          await this.backfillContract(cfg);
        }

        await this.attachLiveListeners(cfg);
      } catch (e) {
        this.logger.error(`Init listener failed for ${cfg.address}`, e);
      }
    }
  }

  /**
   * Start all periodic tasks
   */
  private startPeriodicTasks(): void {
    // Incremental scanning
    const scanIntervalMs = Number(process.env.RELAYER_SCAN_INTERVAL_MS || 15000);
    this.scanInterval = setInterval(
      () =>
        this.incrementalScanTick().catch((err) =>
          this.logger.error('Incremental scan failed', err)
        ),
      scanIntervalMs
    ).unref();

    // Watchdog for health monitoring
    const watchdogMs = Number(process.env.RELAYER_WATCHDOG_INTERVAL_MS || 30000);
    this.watchdogInterval = setInterval(
      () =>
        this.watchdogTick().catch((err) =>
          this.logger.error('Watchdog failed', err)
        ),
      watchdogMs
    ).unref();

    // Auto repair action links
    const repairMs = Number(process.env.RELAYER_REPAIR_INTERVAL_MS || 600000);
    this.repairInterval = setInterval(
      () =>
        this.actionLinker.repairActionLinks().catch((err) =>
          this.logger.error('Auto repair failed', err)
        ),
      repairMs
    ).unref();
  }

  /**
   * Stop all periodic tasks
   */
  private stopPeriodicTasks(): void {
    [this.watchdogInterval, this.scanInterval, this.repairInterval].forEach(
      (interval) => {
        if (interval) {
          clearInterval(interval);
        }
      }
    );

    this.watchdogInterval = undefined;
    this.scanInterval = undefined;
    this.repairInterval = undefined;
  }

  /**
   * Incremental scan tick
   */
  private async incrementalScanTick(): Promise<void> {
    if (this.stopped) return;

    for (const cfg of this.contracts) {
      try {
        await this.scanBridgeEventsForConfig(cfg);
      } catch (e) {
        this.logger.error(`Incremental scan failed for ${cfg.address}:`, e);
      }
    }

    await this.persistStateTooDB();
  }

  /**
   * Scan bridge events for a specific config
   */
  private async scanBridgeEventsForConfig(cfg: BridgeConfig): Promise<void> {
    const scanConfig = await this.eventScanner.calculateScanConfig(cfg);
    if (!scanConfig) return;

    const { logs } = await this.eventScanner.scanBridgeEvents(cfg, scanConfig);

    // Process events in order
    for (const log of logs) {
      try {
        const parsed = this.eventScanner.parseEvent(log);
        if (!parsed) continue;

        await this.eventProcessor.processEvent(cfg, parsed.name, parsed.args, log);
      } catch (e) {
        this.logger.debug(`Failed to process log: ${(e as Error).message}`);
      }
    }

    // Update lastBlock safely
    await this.updateLastBlockSafely(cfg, scanConfig.toBlock);
  }

  /**
   * Backfill historical events
   */
  private async backfillContract(cfg: BridgeConfig): Promise<void> {
    try {
      const deployment = await this.prisma.bridgeDeployment.findUnique({
        where: {
          bridgeAddress_chainId: {
            bridgeAddress: cfg.address.toLowerCase(),
            chainId: cfg.chainId,
          },
        },
      });

      const latest = await this.connectionManager.getLatestBlock(cfg);
      if (latest === null) return;

      const fromBase = deployment?.lastBlock
        ? deployment.lastBlock + 1
        : cfg.startBlock!;

      if (fromBase > latest) return;

      const chunkSize = Number(process.env.BACKFILL_BLOCK_CHUNK || 1500);
      await this.eventScanner.backfillEvents(cfg, fromBase, latest, chunkSize);
    } catch (e) {
      this.logger.error('Backfill failed', e);
    }
  }

  /**
   * Attach live event listeners
   */
  private async attachLiveListeners(cfg: BridgeConfig): Promise<void> {
    const provider = this.connectionManager.getProvider(cfg);
    const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, provider);

    const handler = async (eventName: string, args: any[]) => {
      const evt = args[args.length - 1];
      const parsed = { name: eventName, args };
      
      await this.eventProcessor.processEvent(cfg, parsed.name, parsed.args, evt);

      if (evt?.blockNumber !== undefined) {
        await this.updateLastBlockSafely(cfg, evt.blockNumber).catch((err) => {
          this.logger.warn(`Failed to update lastBlock for live event: ${err.message}`);
        });
      }
    };

    // Remove existing listeners
    contract.removeAllListeners?.();

    // Attach new listeners
    const eventNames = [
      'Locked', 'BurnInitiated', 'MintExecuted', 'ReleaseExecuted',
      'ActionProposed', 'ActionApproved', 'ActionExecuted', 'ActionCanceled',
      'TimelockUpdated', 'EmergencyPause', 'WrappedTokenDeployed', 'SignersUpdated'
    ];

    eventNames.forEach(eventName => {
      contract.on(eventName, (...args) => handler(eventName, args));
    });
  }

  /**
   * Watchdog tick for health monitoring
   */
  private async watchdogTick(): Promise<void> {
    for (const cfg of this.contracts) {
      try {
        const latest = await this.connectionManager.getLatestBlock(cfg);
        if (latest !== null) {
          await this.updateLastBlockSafely(cfg, latest);
        }
      } catch (e) {
        this.logger.error('Watchdog tick failed for config:', e);
        
        // Attempt provider refresh on failures
        try {
          await this.connectionManager.refreshProvider(cfg);
          await this.attachLiveListeners(cfg);
          this.logger.warn(`Provider refreshed for ${cfg.address}:${cfg.chainId}`);
        } catch (e2) {
          this.logger.error(
            `Provider refresh failed for ${cfg.address}:${cfg.chainId}: ${(e2 as Error).message}`
          );
        }
      }
    }
  }

  // ============= Database Operations =============

  private async loadLastBlockFromDB(
    bridgeAddress: string,
    chainId: number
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
        `Failed to load lastBlock for ${bridgeAddress}:${chainId}: ${(e as Error).message}`
      );
      return undefined;
    }
  }

  private async updateLastBlockSafely(cfg: BridgeConfig, newBlock: number): Promise<void> {
    const key = `${cfg.address.toLowerCase()}:${cfg.chainId}`;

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

  private async doUpdateLastBlock(cfg: BridgeConfig, newBlock: number): Promise<void> {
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
      cfg.lastBlock = newBlock;
    } catch (e) {
      this.logger.error(
        `Failed to update lastBlock for ${cfg.address}:${cfg.chainId}: ${(e as Error).message}`
      );
      throw e;
    }
  }

  private async upsertBridgeDeployment(cfg: BridgeConfig): Promise<void> {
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
  }

  private async persistStateTooDB(): Promise<void> {
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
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
        break;
      } catch (e) {
        const msg = (e as Error).message || '';
        if (msg.includes('write conflict') || msg.includes('deadlock')) {
          this.logger.warn(
            `Prisma transaction conflict, retrying (${attempt}/${maxRetries})...`
          );
          if (attempt === maxRetries) {
            this.logger.error(`Failed to persist state after ${maxRetries} attempts: ${msg}`);
            throw e;
          }
          await new Promise((res) => setTimeout(res, 100 * attempt));
        } else {
          this.logger.error(`Failed to persist state: ${msg}`);
          throw e;
        }
      }
    }
  }

  private async waitForPendingUpdates(): Promise<void> {
    this.logger.log('Waiting for pending state updates to complete...');
    const pendingUpdates = Array.from(this.stateLocks.values());
    if (pendingUpdates.length > 0) {
      await Promise.allSettled(pendingUpdates);
    }
  }

  private async persistFinalState(): Promise<void> {
    this.logger.log('Persisting final state to database...');
    try {
      await this.persistStateTooDB();
      this.logger.log('State successfully persisted to database');
    } catch (err) {
      this.logger.error('Failed to persist state on destroy:', err);
      throw err;
    }
  }

  // ============= Public API Methods =============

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
    const healthStatus = await this.healthMonitoring.getDetailedHealth();

    return {
      deployments,
      count: deployments.length,
      ...healthStatus,
    };
  }

  async getAction(id: string) {
    return this.prisma.action.findUnique({ 
      where: { actionId: id.toLowerCase() } 
    });
  }

  async getApprovals(id: string) {
    return this.prisma.actionApprovedEvent.findMany({
      where: { actionId: id.toLowerCase() },
      orderBy: { timestamp: 'asc' },
    });
  }

  async getDeposit(id: string) {
    return this.prisma.lockedEvent.findUnique({
      where: { depositId: id.toLowerCase() },
    });
  }

  async getBurn(id: string) {
    return this.prisma.burnInitiatedEvent.findUnique({
      where: { burnId: id.toLowerCase() },
    });
  }

  async stats() {
    const [pending, executed, canceled] = await Promise.all([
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
    const actionIdLc = id.toLowerCase();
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

  async resolveTokenMapping(params: {
    bridgeAddress?: string;
    chainId?: number;
    wrapped?: string;
    original?: string;
  }) {
    const bridgeAddress = params.bridgeAddress?.toLowerCase();
    const chainId = params.chainId;
    const wrapped = params.wrapped?.toLowerCase();
    const original = params.original?.toLowerCase();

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

  debugComputeActionId(type: number, originId: string) {
    const computed = this.actionLinker.computeActionId(type, originId);
    return {
      type,
      originId,
      computedActionId: computed,
      prefix: ethers.id('ACTION'),
    };
  }

  async repairActionLinks() {
    return this.actionLinker.repairActionLinks();
  }

  async regenerateExpectedActionIds() {
    return this.actionLinker.regenerateExpectedActionIds();
  }

  async testActionIdConsistency(type: number, originId: string) {
    const localActionId = this.actionLinker.computeActionId(type, originId);

    try {
      const cfg = this.contracts[0];
      if (!cfg) {
        this.logger.error('No bridge contract configured for testing');
        return { error: 'No bridge contract configured' };
      }

      const provider = this.connectionManager.getProvider(cfg);
      const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, provider);

      let normalizedOriginId: string;
      if (originId.startsWith('0x')) {
        const hex = originId.slice(2).padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      } else {
        const hex = originId.padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      }

      const contractActionId = await contract.viewActionId(type, normalizedOriginId);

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

      this.logger.log(`ActionId test result: ${JSON.stringify(result, null, 2)}`);
      return result;
    } catch (e) {
      this.logger.error(`testActionIdConsistency failed: ${(e as Error).message}`);
      return {
        type,
        originId,
        localActionId,
        error: (e as Error).message,
      };
    }
  }
}