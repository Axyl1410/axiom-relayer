/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-misused-promises */
/* eslint-disable @typescript-eslint/require-await */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ethers } from 'ethers';
import { PrismaService } from '../../database/prisma/prisma.service';

@Injectable()
export class ProposerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProposerService.name);
  private providers: Record<string, ethers.JsonRpcProvider> = {};
  private healthCheckInterval?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    this.logger.log('Proposer service initializing...');

    // Start health check interval
    const healthCheckMs = Number(
      process.env.PROPOSER_HEALTH_CHECK_INTERVAL_MS || 30000,
    );
    this.healthCheckInterval = setInterval(
      () =>
        this.healthCheckTick().catch((err) =>
          this.logger.error('Health check failed', err),
        ),
      healthCheckMs,
    ).unref();

    this.logger.log('Proposer service initialized');
  }

  async onModuleDestroy() {
    this.logger.log('Proposer service shutting down...');
    this.stopped = true;

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = undefined;
    }

    // Clean up providers
    Object.values(this.providers).forEach((provider) => provider.destroy?.());
    this.providers = {};

    this.logger.log('Proposer service shutdown complete');
  }

  private async healthCheckTick() {
    if (this.stopped) return;

    try {
      // Check database connection by counting bridge deployments
      const deploymentCount = await this.prisma.bridgeDeployment.count();

      this.logger.debug(
        `Health check: ${deploymentCount} bridge deployments found`,
      );
    } catch (e) {
      this.logger.error('Proposer health check failed:', e);
    }
  }

  getStatus() {
    return {
      status: 'active',
      message: 'Proposer is running',
      providers: Object.keys(this.providers).length,
      timestamp: new Date().toISOString(),
    };
  }

  // Method to get provider for a specific chain
  async getProvider(
    rpcUrl: string,
    chainId: number,
  ): Promise<ethers.JsonRpcProvider> {
    const key = `${chainId}:${rpcUrl}`;

    if (!this.providers[key]) {
      this.logger.log(`Creating new provider for chain ${chainId}`);
      this.providers[key] = new ethers.JsonRpcProvider(rpcUrl, chainId);

      // Configure provider settings
      const timeoutMs = Number(process.env.PROPOSER_RPC_TIMEOUT_MS || 30000);
      const retryCount = Number(process.env.PROPOSER_RPC_RETRY_COUNT || 3);

      try {
        (this.providers[key] as any).timeout = timeoutMs;
        (this.providers[key] as any).retryCount = retryCount;
      } catch {
        this.logger.error(`Failed to configure provider for chain ${chainId}:`);
      }
    }

    return this.providers[key];
  }

  // Method to check blockchain connectivity
  async checkConnectivity(rpcUrl: string, chainId: number): Promise<boolean> {
    try {
      const provider = await this.getProvider(rpcUrl, chainId);
      const network = await provider.getNetwork();
      return Number(network.chainId) === chainId;
    } catch (e) {
      this.logger.error(`Connectivity check failed for chain ${chainId}:`, e);
      return false;
    }
  }

  // Method to get latest block number
  async getLatestBlock(
    rpcUrl: string,
    chainId: number,
  ): Promise<number | null> {
    try {
      const provider = await this.getProvider(rpcUrl, chainId);
      return await provider.getBlockNumber();
    } catch (e) {
      this.logger.error(`Failed to get latest block for chain ${chainId}:`, e);
      return null;
    }
  }
}
