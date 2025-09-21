// Bridge-related TypeScript interfaces

export interface BridgeConfig {
  address: string;
  chainId: number;
  isSourceChain: boolean;
  rpcUrl: string;
  startBlock?: number;
  lastBlock?: number;
}

export interface BridgeDeployment {
  id: string;
  bridgeAddress: string;
  chainId: number;
  isSourceChain: boolean;
  lastBlock: number;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface BridgeEvent {
  transactionHash: string;
  blockNumber: number;
  logIndex: number;
  address: string;
  data: any;
}

export interface ConnectionHealth {
  lastSuccessfulCall: number;
  consecutiveFailures: number;
  isHealthy: boolean;
}

export interface ScanConfig {
  fromBlock: number;
  toBlock: number;
  range: number;
}

export interface EventProcessingResult {
  processed: number;
  failed: number;
  skipped: number;
}

export interface ActionLinkResult {
  success: boolean;
  actionId?: string;
  originId?: string;
  error?: string;
}

export interface HealthStatus {
  status: 'healthy' | 'unhealthy' | 'degraded';
  message: string;
  timestamp: Date;
  details?: Record<string, any>;
}
