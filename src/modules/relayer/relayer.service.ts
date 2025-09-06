/* eslint-disable */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ActionType } from '@prisma/client';
import { ethers, isAddress } from 'ethers';
import { PrismaService } from '../../database/prisma/prisma.service';

// ABI subset (updated with indexed keywords to match on-chain events, prevents parse errors)
const ABI = [
  'constructor(bool isSource, address[] signers_, uint256 threshold_, uint256 timelockSeconds_)',
  'error AlreadyApproved()',
  'error AmountZero()',
  'error BadThreshold()',
  'error BurnProcessed()',
  'error Canceled()',
  'error EnforcedPause()',
  'error Executed()',
  'error Exists()',
  'error ExpectedPause()',
  'error LengthMismatch()',
  'error NeedApprovals()',
  'error NoAction()',
  'error NoWrapped()',
  'error NotSigner()',
  'error NotSource()',
  'error NotTarget()',
  'error OwnableInvalidOwner(address owner)',
  'error OwnableUnauthorizedAccount(address account)',
  'error ReentrancyGuardReentrantCall()',
  'error SafeERC20FailedOperation(address token)',
  'error SrcMismatch()',
  'error TgtMismatch()',
  'error TimelockNotPassed()',
  'error UsedId()',
  'event ActionApproved(bytes32 indexed actionId, address indexed signer, uint256 approvals, uint256 threshold)',
  'event ActionCanceled(bytes32 indexed actionId, address indexed caller)',
  'event ActionExecuted(bytes32 indexed actionId)',
  'event ActionProposed(bytes32 indexed actionId, uint8 actionType, address token, address to, uint256 amount)',
  'event BurnInitiated(bytes32 indexed burnId, address indexed wrappedToken, address indexed from, address to, uint256 amount, uint256 sourceChainId, uint256 targetChainId)',
  'event EmergencyPause(bool paused)',
  'event Locked(bytes32 indexed depositId, address indexed token, address indexed from, address to, uint256 amount, uint256 sourceChainId, uint256 targetChainId)',
  'event MintExecuted(bytes32 indexed depositId, address indexed token, address indexed to, uint256 amount)',
  'event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)',
  'event Paused(address account)',
  'event ReleaseExecuted(bytes32 indexed burnId, address indexed token, address indexed to, uint256 amount)',
  'event SignersUpdated(address[] signers, uint256 threshold)',
  'event TimelockUpdated(uint256 seconds_)',
  'event Unpaused(address account)',
  'event WrappedTokenDeployed(address indexed originalToken, address indexed wrappedToken, string name, string symbol, uint8 decimals)',
  'function actions(bytes32) view returns (uint128 amount, uint64 sourceChainId, uint64 targetChainId, uint64 createdAt, address token, address to, uint32 approvals, uint8 actionType, bool executed, bool canceled)',
  'function approveAction(bytes32 actionId)',
  'function approvedBy(bytes32, address) view returns (bool)',
  'function batchApprove(bytes32[] actionIds)',
  'function batchExecute(bytes32[] actionIds, bytes32[] originalIds)',
  'function burnWrapped(address originalToken, uint256 amount, address recipientOnSource, uint256 sourceChainId)',
  'function cancelAction(bytes32 actionId)',
  'function executeAction(bytes32 actionId, bytes32 originalId)',
  'function getSigners() view returns (address[])',
  'function isSigner(address) view returns (bool)',
  'function isSourceChain() view returns (bool)',
  'function lock(address token, uint256 amount, address recipient, uint256 targetChainId)',
  'function nonce() view returns (uint64)',
  'function owner() view returns (address)',
  'function pause()',
  'function paused() view returns (bool)',
  'function processedIds(bytes32) view returns (bool)',
  'function proposeMint(bytes32 depositId, address originalToken, address to, uint256 amount, uint256 sourceChainId, uint256 targetChainId)',
  'function proposeRelease(bytes32 burnId, address originalToken, address to, uint256 amount, uint256 sourceChainId, uint256 targetChainId)',
  'function renounceOwnership()',
  'function setTimelock(uint256 seconds_)',
  'function setWrappedTokenFactory(address factory)',
  'function signers(uint256) view returns (address)',
  'function thisChainId() view returns (uint64)',
  'function threshold() view returns (uint256)',
  'function timelockSeconds() view returns (uint64)',
  'function transferOwnership(address newOwner)',
  'function unpause()',
  'function updateSigners(address[] signers_, uint256 threshold_)',
  'function viewActionId(uint8 actionType, bytes32 originId) pure returns (bytes32)',
  'function wrappedFor(address) view returns (address)',
  'function wrappedTokenFactory() view returns (address)',
];

interface BridgeConfig {
  address: string;
  chainId: number;
  isSourceChain: boolean;
  rpcUrl: string;
  startBlock?: number;
  lastBlock?: number; // Track incremental scan state
}

@Injectable()
export class RelayerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RelayerService.name);
  private providers: Record<string, ethers.JsonRpcProvider> = {};
  private contracts: BridgeConfig[] = [];
  private stopped = false;
  private watchdogInterval?: NodeJS.Timeout;
  private scanInterval?: NodeJS.Timeout;
  private stateLocks = new Map<string, Promise<void>>();

  constructor(private readonly prisma: PrismaService) {}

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
        `Failed to update lastBlock for ${cfg.address}:${cfg.chainId}: ${(e as Error).message}`,
      );
      throw e;
    }
  }

  private async persistStateTooDB() {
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
    }

    await this.initListeners();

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
      this.providers[key] = new ethers.JsonRpcProvider(cfg.rpcUrl);
    }
    return this.providers[key];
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

    // Persist state after scanning
    await this.persistStateTooDB();
  }

  private async scanBridgeEvents(cfg: BridgeConfig) {
    const provider = this.getProvider(cfg);
    const latest = await provider.getBlockNumber();
    const range = Number(process.env.RELAYER_SCAN_RANGE_BLOCKS || 1000);

    let fromBlock: number;
    if (cfg.lastBlock !== undefined) {
      fromBlock = cfg.lastBlock + 1;
    } else if (cfg.startBlock !== undefined) {
      fromBlock = cfg.startBlock;
    } else {
      fromBlock = Math.max(0, latest - range);
    }

    if (fromBlock > latest) return;

    this.logger.debug(
      `Scanning ${cfg.address} blocks ${fromBlock}-${latest} (${latest - fromBlock + 1} blocks)`,
    );

    const iface = new ethers.Interface(ABI);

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
      toBlock: latest,
      topics: [eventTopics], // Any of these topics
    });

    this.logger.debug(
      `Found ${logs.length} events in range ${fromBlock}-${latest} for ${cfg.address}`,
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

    // Update lastBlock safely
    await this.updateLastBlockSafely(cfg, latest);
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
      const iface = new ethers.Interface(ABI);
      const chunk = Number(process.env.BACKFILL_BLOCK_CHUNK || 1500);
      this.logger.log(
        `Backfill ${cfg.address} chain ${cfg.chainId} from ${fromBase} -> ${latest}`,
      );
      for (let from = fromBase; from <= latest; from += chunk + 1) {
        const to = Math.min(from + chunk, latest);
        for (const frag of ABI) {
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
      // Ensure originId is properly formatted
      const normalizedOriginId = originId.startsWith('0x')
        ? originId
        : `0x${originId}`;
      // solidityPacked with types bytes32,uint8,bytes32
      const id = ethers.keccak256(
        ethers.solidityPacked(
          ['bytes32', 'uint8', 'bytes32'],
          [prefix, t, normalizedOriginId],
        ),
      );
      const result = id.toLowerCase();
      this.logger.debug(
        `computeActionId: type=${t}, originId=${normalizedOriginId} -> actionId=${result}`,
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
    const contract = new ethers.Contract(cfg.address, ABI, provider);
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
        await this.linkOriginToAction(expectedActionId, depositIdLc);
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
        await this.linkOriginToAction(expectedActionId, burnIdLc);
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
      await this.reverseLinkAction(actionIdLc);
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
          const contract = new ethers.Contract(cfg.address, ABI, provider);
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
        return;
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
        return;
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
    } catch (e) {
      this.logger.error('linkOriginToAction failed', e as any);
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
        return;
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
    } catch (e) {
      this.logger.error('reverseLinkAction failed', e as any);
    }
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
    return { deployments, count: deployments.length };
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

  private async watchdogTick() {
    for (const cfg of this.contracts) {
      try {
        const provider = this.getProvider(cfg);
        const latest = await provider.getBlockNumber();
        await this.updateLastBlockSafely(cfg, latest);
      } catch (e) {
        this.logger.error('watchdogTick item', e as any);
      }
    }
  }
}
