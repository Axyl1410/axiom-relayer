import { Injectable, Logger } from '@nestjs/common';
import { ethers, isAddress } from 'ethers';
import { BridgeConfig, ConnectionHealth } from '../types/bridge.types';

@Injectable()
export class ConnectionManagerService {
  private readonly logger = new Logger(ConnectionManagerService.name);
  private providers: Record<string, ethers.JsonRpcProvider> = {};
  private connectionHealth = new Map<string, ConnectionHealth>();

  /**
   * Tạo hoặc lấy provider cho một bridge config
   */
  getProvider(cfg: BridgeConfig): ethers.JsonRpcProvider {
    const key = this.providerKey(cfg);
    
    if (!this.providers[key]) {
      this.logger.log(`Creating provider for ${key}`);
      this.providers[key] = new ethers.JsonRpcProvider(cfg.rpcUrl, cfg.chainId);
      
      this.configureProvider(this.providers[key], key);
      this.initializeConnectionHealth(key);
    }
    
    return this.providers[key];
  }

  /**
   * Validate provider và contract
   */
  async validateProviderAndContract(cfg: BridgeConfig): Promise<boolean> {
    try {
      const provider = this.getProvider(cfg);
      
      // Kiểm tra chain ID
      const network = await provider.getNetwork();
      if (Number(network.chainId) !== Number(cfg.chainId)) {
        this.logger.error(
          `Provider chainId mismatch for ${cfg.rpcUrl}. Expected ${cfg.chainId} but got ${Number(network.chainId)}`
        );
        return false;
      }

      // Kiểm tra contract code
      const code = await provider.getCode(cfg.address);
      if (!code || code === '0x') {
        this.logger.error(
          `No contract code at ${cfg.address} on chain ${cfg.chainId}`
        );
        return false;
      }

      this.updateConnectionHealth(this.providerKey(cfg), true);
      return true;
    } catch (e) {
      this.logger.error(
        `validateProviderAndContract failed for ${cfg.address}:${cfg.chainId}: ${(e as Error).message}`
      );
      this.updateConnectionHealth(this.providerKey(cfg), false);
      return false;
    }
  }

  /**
   * Kiểm tra connectivity cho một chain
   */
  async checkConnectivity(cfg: BridgeConfig): Promise<boolean> {
    try {
      const provider = this.getProvider(cfg);
      const network = await provider.getNetwork();
      const isValid = Number(network.chainId) === cfg.chainId;
      
      this.updateConnectionHealth(this.providerKey(cfg), isValid);
      return isValid;
    } catch (e) {
      this.logger.error(`Connectivity check failed for chain ${cfg.chainId}:`, e);
      this.updateConnectionHealth(this.providerKey(cfg), false);
      return false;
    }
  }

  /**
   * Lấy latest block number
   */
  async getLatestBlock(cfg: BridgeConfig): Promise<number | null> {
    try {
      const provider = this.getProvider(cfg);
      const blockNumber = await provider.getBlockNumber();
      
      this.updateConnectionHealth(this.providerKey(cfg), true);
      return blockNumber;
    } catch (e) {
      this.logger.error(`Failed to get latest block for chain ${cfg.chainId}:`, e);
      this.updateConnectionHealth(this.providerKey(cfg), false);
      return null;
    }
  }

  /**
   * Refresh provider connection
   */
  async refreshProvider(cfg: BridgeConfig): Promise<void> {
    const key = this.providerKey(cfg);
    this.logger.log(`Refreshing provider for ${key}...`);

    try {
      // Destroy existing provider
      this.providers[key]?.destroy?.();
      delete this.providers[key];
      this.connectionHealth.delete(key);

      // Recreate provider
      this.getProvider(cfg);
      await this.validateProviderAndContract(cfg);

      this.logger.log(`Provider refreshed successfully for ${key}`);
    } catch (e) {
      this.logger.error(`Failed to refresh provider for ${key}:`, e);
      throw e;
    }
  }

  /**
   * Lấy connection health cho tất cả providers
   */
  getConnectionHealth(): Array<{ key: string; health: ConnectionHealth }> {
    return Array.from(this.connectionHealth.entries()).map(([key, health]) => ({
      key,
      health,
    }));
  }

  /**
   * Kiểm tra xem connection có healthy không
   */
  isConnectionHealthy(cfg: BridgeConfig): boolean {
    const key = this.providerKey(cfg);
    const health = this.connectionHealth.get(key);
    return health?.isHealthy ?? false;
  }

  /**
   * Cleanup all providers
   */
  destroy(): void {
    this.logger.log('Destroying all providers...');
    
    Object.values(this.providers).forEach(provider => provider.destroy?.());
    this.providers = {};
    this.connectionHealth.clear();
    
    this.logger.log('All providers destroyed');
  }

  /**
   * Update connection health status
   */
  updateConnectionHealth(key: string, success: boolean): void {
    const health = this.connectionHealth.get(key) || {
      lastSuccessfulCall: Date.now(),
      consecutiveFailures: 0,
      isHealthy: true,
    };

    if (success) {
      health.lastSuccessfulCall = Date.now();
      health.consecutiveFailures = 0;
      health.isHealthy = true;
    } else {
      health.consecutiveFailures++;
      const maxFailures = Number(process.env.MAX_CONSECUTIVE_FAILURES || 5);
      health.isHealthy = health.consecutiveFailures < maxFailures;

      if (!health.isHealthy) {
        this.logger.warn(
          `Connection unhealthy for ${key}: ${health.consecutiveFailures} consecutive failures`
        );
      }
    }

    this.connectionHealth.set(key, health);
  }

  private providerKey(cfg: BridgeConfig): string {
    return `${cfg.chainId}:${cfg.rpcUrl}`;
  }

  private configureProvider(provider: ethers.JsonRpcProvider, key: string): void {
    try {
      const pollingMs = Number(process.env.POLLING_INTERVAL_MS || 4000);
      const timeoutMs = Number(process.env.RPC_TIMEOUT_MS || 30000);
      const retryCount = Number(process.env.RPC_RETRY_COUNT || 3);

      (provider as any).pollingInterval = pollingMs;
      (provider as any).timeout = timeoutMs;
      (provider as any).retryCount = retryCount;
    } catch (e) {
      this.logger.warn(`Failed to configure provider ${key}:`, e);
    }
  }

  private initializeConnectionHealth(key: string): void {
    this.connectionHealth.set(key, {
      lastSuccessfulCall: Date.now(),
      consecutiveFailures: 0,
      isHealthy: true,
    });
  }
}