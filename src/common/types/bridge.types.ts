// Bridge-related TypeScript interfaces

export interface BridgeConfig {
  address: string;
  chainId: number;
  isSourceChain: boolean;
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
