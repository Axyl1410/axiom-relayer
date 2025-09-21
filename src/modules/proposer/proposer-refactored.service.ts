import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ethers } from 'ethers';
import { ActionType } from '@prisma/client';
import { PrismaService } from '../../database/prisma/prisma.service';
import { BRIDGE_ABI } from '../../blockchain/abi/bridge.abi';
import { BridgeConfig } from '../../common/types/bridge.types';
import {
  ConnectionManagerService,
  HealthMonitoringService,
} from '../../common/services';

export interface ProposalRequest {
  bridgeAddress: string;
  chainId: number;
  actionType: 'mint' | 'release';
  originId: string;
  token: string;
  to: string;
  amount: string;
  sourceChainId: number;
  targetChainId: number;
}

export interface ProposalResult {
  success: boolean;
  txHash?: string;
  actionId?: string;
  error?: string;
}

@Injectable()
export class ProposerRefactoredService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProposerRefactoredService.name);
  private contracts: BridgeConfig[] = [];
  private stopped = false;
  private monitoringInterval?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectionManager: ConnectionManagerService,
    private readonly healthMonitoring: HealthMonitoringService
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadBridgeConfigs();
    this.startMonitoring();
    
    this.logger.log('Proposer service initialized with refactored architecture');
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Proposer service shutting down...');
    this.stopped = true;

    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = undefined;
    }

    this.logger.log('Proposer service shutdown complete');
  }

  /**
   * Load bridge configurations from environment
   */
  private async loadBridgeConfigs(): Promise<void> {
    const addresses = (process.env.BRIDGE_ADDRESSES || '').split(',').filter(Boolean);
    const chainIds = (process.env.BRIDGE_CHAIN_IDS || '').split(',').map(Number);
    const sourceFlags = (process.env.BRIDGE_IS_SOURCE || '').split(',').map((v) => v === '1');
    const rpcUrls = (process.env.RPC_URLS || '').split(',').filter(Boolean);

    if (!addresses.length) {
      this.logger.warn('No bridge addresses configured for proposer');
      return;
    }

    for (let i = 0; i < addresses.length; i++) {
      const cfg: BridgeConfig = {
        address: addresses[i].trim(),
        chainId: chainIds[i] ?? 0,
        isSourceChain: sourceFlags[i] ?? false,
        rpcUrl: rpcUrls[i] ?? (process.env.RPC_URL || ''),
      };

      if (!cfg.rpcUrl) {
        this.logger.error(`Missing RPC URL for bridge index ${i}`);
        continue;
      }

      // Validate connection
      const isValid = await this.connectionManager.validateProviderAndContract(cfg);
      if (isValid) {
        this.contracts.push(cfg);
        this.logger.log(`Added bridge config: ${cfg.address}:${cfg.chainId}`);
      } else {
        this.logger.error(`Invalid bridge config: ${cfg.address}:${cfg.chainId}`);
      }
    }
  }

  /**
   * Start monitoring tasks
   */
  private startMonitoring(): void {
    const monitoringMs = Number(process.env.PROPOSER_MONITORING_INTERVAL_MS || 60000);
    this.monitoringInterval = setInterval(
      () =>
        this.monitoringTick().catch((err) =>
          this.logger.error('Monitoring tick failed', err)
        ),
      monitoringMs
    ).unref();
  }

  /**
   * Monitoring tick for health checks and auto-proposals
   */
  private async monitoringTick(): Promise<void> {
    if (this.stopped) return;

    try {
      // Check for pending actions that need proposals
      await this.checkForAutoProposals();
      
      // Health check for connections
      for (const cfg of this.contracts) {
        if (!this.connectionManager.isConnectionHealthy(cfg)) {
          this.logger.warn(`Connection unhealthy for ${cfg.address}:${cfg.chainId}`);
          try {
            await this.connectionManager.refreshProvider(cfg);
          } catch (e) {
            this.logger.error(`Failed to refresh provider for ${cfg.address}:${cfg.chainId}`, e);
          }
        }
      }
    } catch (e) {
      this.logger.error('Monitoring tick failed:', e);
    }
  }

  /**
   * Check for auto-proposals based on pending locked/burn events
   */
  private async checkForAutoProposals(): Promise<void> {
    // Find locked events without corresponding actions
    const unprocessedLocks = await this.prisma.lockedEvent.findMany({
      where: {
        expectedActionId: { not: null },
      },
      take: 10, // Limit to avoid overwhelming
    });

    for (const lock of unprocessedLocks) {
      if (!lock.expectedActionId) continue;

      // Check if action already exists
      const existingAction = await this.prisma.action.findUnique({
        where: { actionId: lock.expectedActionId },
      });

      if (!existingAction) {
        try {
          await this.proposeMintForLock(lock);
        } catch (e) {
          this.logger.error(`Failed to auto-propose mint for ${lock.depositId}:`, e);
        }
      }
    }

    // Find burn events without corresponding actions
    const unprocessedBurns = await this.prisma.burnInitiatedEvent.findMany({
      where: {
        expectedActionId: { not: null },
      },
      take: 10,
    });

    for (const burn of unprocessedBurns) {
      if (!burn.expectedActionId) continue;

      const existingAction = await this.prisma.action.findUnique({
        where: { actionId: burn.expectedActionId },
      });

      if (!existingAction) {
        try {
          await this.proposeReleaseForBurn(burn);
        } catch (e) {
          this.logger.error(`Failed to auto-propose release for ${burn.burnId}:`, e);
        }
      }
    }
  }

  /**
   * Propose mint action for a locked event
   */
  async proposeMintForLock(lock: any): Promise<ProposalResult> {
    try {
      // Find target bridge config
      const targetCfg = this.contracts.find(cfg => cfg.chainId === lock.targetChainId);
      if (!targetCfg) {
        return {
          success: false,
          error: `No bridge config found for target chain ${lock.targetChainId}`,
        };
      }

      const provider = this.connectionManager.getProvider(targetCfg);
      
      // Get signer (should be configured via environment)
      const privateKey = process.env.PROPOSER_PRIVATE_KEY;
      if (!privateKey) {
        return {
          success: false,
          error: 'PROPOSER_PRIVATE_KEY not configured',
        };
      }

      const wallet = new ethers.Wallet(privateKey, provider);
      const contract = new ethers.Contract(targetCfg.address, BRIDGE_ABI, wallet);

      // Propose mint
      const tx = await contract.proposeMint(
        lock.depositId,
        lock.token,
        lock.to,
        lock.amount,
        lock.sourceChainId,
        lock.targetChainId
      );

      await tx.wait();

      this.logger.log(`Proposed mint for ${lock.depositId}, tx: ${tx.hash}`);

      return {
        success: true,
        txHash: tx.hash,
        actionId: lock.expectedActionId,
      };
    } catch (e) {
      this.logger.error(`Failed to propose mint for ${lock.depositId}:`, e);
      return {
        success: false,
        error: (e as Error).message,
      };
    }
  }

  /**
   * Propose release action for a burn event
   */
  async proposeReleaseForBurn(burn: any): Promise<ProposalResult> {
    try {
      // Find target bridge config
      const targetCfg = this.contracts.find(cfg => cfg.chainId === burn.targetChainId);
      if (!targetCfg) {
        return {
          success: false,
          error: `No bridge config found for target chain ${burn.targetChainId}`,
        };
      }

      const provider = this.connectionManager.getProvider(targetCfg);
      
      const privateKey = process.env.PROPOSER_PRIVATE_KEY;
      if (!privateKey) {
        return {
          success: false,
          error: 'PROPOSER_PRIVATE_KEY not configured',
        };
      }

      const wallet = new ethers.Wallet(privateKey, provider);
      const contract = new ethers.Contract(targetCfg.address, BRIDGE_ABI, wallet);

      // Get original token address (need to resolve from wrapped token)
      const originalToken = await this.resolveOriginalToken(burn.wrappedToken, targetCfg);
      if (!originalToken) {
        return {
          success: false,
          error: `Cannot resolve original token for wrapped token ${burn.wrappedToken}`,
        };
      }

      // Propose release
      const tx = await contract.proposeRelease(
        burn.burnId,
        originalToken,
        burn.to,
        burn.amount,
        burn.sourceChainId,
        burn.targetChainId
      );

      await tx.wait();

      this.logger.log(`Proposed release for ${burn.burnId}, tx: ${tx.hash}`);

      return {
        success: true,
        txHash: tx.hash,
        actionId: burn.expectedActionId,
      };
    } catch (e) {
      this.logger.error(`Failed to propose release for ${burn.burnId}:`, e);
      return {
        success: false,
        error: (e as Error).message,
      };
    }
  }

  /**
   * Manual proposal method
   */
  async proposeAction(request: ProposalRequest): Promise<ProposalResult> {
    try {
      const cfg = this.contracts.find(
        c => c.address.toLowerCase() === request.bridgeAddress.toLowerCase() &&
             c.chainId === request.chainId
      );

      if (!cfg) {
        return {
          success: false,
          error: `Bridge config not found for ${request.bridgeAddress}:${request.chainId}`,
        };
      }

      const provider = this.connectionManager.getProvider(cfg);
      const privateKey = process.env.PROPOSER_PRIVATE_KEY;
      if (!privateKey) {
        return {
          success: false,
          error: 'PROPOSER_PRIVATE_KEY not configured',
        };
      }

      const wallet = new ethers.Wallet(privateKey, provider);
      const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, wallet);

      let tx: ethers.ContractTransaction;

      if (request.actionType === 'mint') {
        tx = await contract.proposeMint(
          request.originId,
          request.token,
          request.to,
          request.amount,
          request.sourceChainId,
          request.targetChainId
        );
      } else {
        tx = await contract.proposeRelease(
          request.originId,
          request.token,
          request.to,
          request.amount,
          request.sourceChainId,
          request.targetChainId
        );
      }

      await tx.wait();

      // Compute expected actionId
      const actionId = this.computeActionId(
        request.actionType === 'mint' ? 0 : 1,
        request.originId
      );

      this.logger.log(`Proposed ${request.actionType} for ${request.originId}, tx: ${tx.hash}`);

      return {
        success: true,
        txHash: tx.hash,
        actionId,
      };
    } catch (e) {
      this.logger.error(`Failed to propose action:`, e);
      return {
        success: false,
        error: (e as Error).message,
      };
    }
  }

  /**
   * Get bridge configurations
   */
  getBridgeConfigs(): BridgeConfig[] {
    return [...this.contracts];
  }

  /**
   * Get status
   */
  getStatus() {
    return {
      status: 'active',
      message: 'Proposer is running with refactored architecture',
      bridgeCount: this.contracts.length,
      healthyConnections: this.contracts.filter(cfg => 
        this.connectionManager.isConnectionHealthy(cfg)
      ).length,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Check connectivity for a specific bridge
   */
  async checkConnectivity(bridgeAddress: string, chainId: number): Promise<boolean> {
    const cfg = this.contracts.find(
      c => c.address.toLowerCase() === bridgeAddress.toLowerCase() && c.chainId === chainId
    );

    if (!cfg) {
      return false;
    }

    return this.connectionManager.checkConnectivity(cfg);
  }

  /**
   * Get latest block for a specific bridge
   */
  async getLatestBlock(bridgeAddress: string, chainId: number): Promise<number | null> {
    const cfg = this.contracts.find(
      c => c.address.toLowerCase() === bridgeAddress.toLowerCase() && c.chainId === chainId
    );

    if (!cfg) {
      return null;
    }

    return this.connectionManager.getLatestBlock(cfg);
  }

  /**
   * Get detailed health information
   */
  async getHealth() {
    const overallHealth = await this.healthMonitoring.getDetailedHealth();
    const bridgeHealth = this.contracts.map(cfg => ({
      address: cfg.address,
      chainId: cfg.chainId,
      isHealthy: this.connectionManager.isConnectionHealthy(cfg),
    }));

    return {
      ...overallHealth,
      bridges: bridgeHealth,
      proposerStatus: this.getStatus(),
    };
  }

  // ============= Private Helper Methods =============

  /**
   * Resolve original token from wrapped token
   */
  private async resolveOriginalToken(wrappedToken: string, cfg: BridgeConfig): Promise<string | null> {
    try {
      // Try to find from database first
      const mapping = await this.prisma.wrappedTokenDeployedEvent.findFirst({
        where: {
          wrappedToken: wrappedToken.toLowerCase(),
          bridgeAddress: cfg.address.toLowerCase(),
          chainId: cfg.chainId,
        },
        orderBy: { blockNumber: 'desc' },
      });

      if (mapping) {
        return mapping.originalToken;
      }

      // Try to query from contract
      const provider = this.connectionManager.getProvider(cfg);
      const contract = new ethers.Contract(cfg.address, BRIDGE_ABI, provider);
      const original = await contract.originalFor(wrappedToken);
      
      if (original && original !== ethers.ZeroAddress) {
        return original;
      }

      return null;
    } catch (e) {
      this.logger.error(`Failed to resolve original token for ${wrappedToken}:`, e);
      return null;
    }
  }

  /**
   * Compute action ID (same logic as ActionLinkerService)
   */
  private computeActionId(type: number, originId: string): string {
    try {
      const prefix = ethers.id('ACTION');

      let normalizedOriginId: string;
      if (originId.startsWith('0x')) {
        const hex = originId.slice(2).padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      } else {
        const hex = originId.padStart(64, '0');
        normalizedOriginId = `0x${hex}`;
      }

      if (normalizedOriginId.length !== 66) {
        throw new Error(`Invalid bytes32 format: ${normalizedOriginId}`);
      }

      const id = ethers.keccak256(
        ethers.solidityPacked(
          ['bytes32', 'uint8', 'bytes32'],
          [prefix, type, normalizedOriginId]
        )
      );

      return id.toLowerCase();
    } catch (e) {
      this.logger.error(`computeActionId failed: type=${type}, originId=${originId}`, e);
      return '';
    }
  }
}