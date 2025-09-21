import { Injectable, Logger } from '@nestjs/common';
import { ethers } from 'ethers';
import { BRIDGE_ABI } from '../../blockchain/abi/bridge.abi';
import { BridgeConfig, ScanConfig, EventProcessingResult } from '../types/bridge.types';
import { ConnectionManagerService } from './connection-manager.service';

@Injectable()
export class EventScannerService {
  private readonly logger = new Logger(EventScannerService.name);

  constructor(private readonly connectionManager: ConnectionManagerService) {}

  /**
   * Scan events trong một range block
   */
  async scanBridgeEvents(
    cfg: BridgeConfig,
    scanConfig: ScanConfig
  ): Promise<{ logs: ethers.Log[]; processed: number }> {
    // Check connection health trước khi scan
    if (!this.connectionManager.isConnectionHealthy(cfg)) {
      this.logger.warn(`Skipping scan for ${cfg.address}:${cfg.chainId} - connection unhealthy`);
      return { logs: [], processed: 0 };
    }

    const provider = this.connectionManager.getProvider(cfg);
    const { fromBlock, toBlock } = scanConfig;

    if (fromBlock > toBlock) {
      return { logs: [], processed: 0 };
    }

    this.logger.debug(
      `Scanning ${cfg.address} blocks ${fromBlock}-${toBlock} (${toBlock - fromBlock + 1} blocks)`
    );

    try {
      const eventTopics = this.getBridgeEventTopics();
      
      // Batch fetch logs for all events
      const logs = await provider.getLogs({
        address: cfg.address,
        fromBlock,
        toBlock,
        topics: [eventTopics], // Any of these topics
      });

      this.logger.debug(
        `Found ${logs.length} events in range ${fromBlock}-${toBlock} for ${cfg.address}`
      );

      return { logs, processed: logs.length };
    } catch (e) {
      this.logger.error(`Event scanning failed for ${cfg.address}:`, e);
      this.connectionManager.updateConnectionHealth(
        `${cfg.chainId}:${cfg.rpcUrl}`,
        false
      );
      throw e;
    }
  }

  /**
   * Backfill historical events từ startBlock đến latest
   */
  async backfillEvents(
    cfg: BridgeConfig,
    fromBlock: number,
    toBlock: number,
    chunkSize: number = 1500
  ): Promise<EventProcessingResult> {
    this.logger.log(
      `Backfill ${cfg.address} chain ${cfg.chainId} from ${fromBlock} -> ${toBlock}`
    );

    let processed = 0;
    let failed = 0;
    const iface = new ethers.Interface(BRIDGE_ABI);

    for (let from = fromBlock; from <= toBlock; from += chunkSize + 1) {
      const to = Math.min(from + chunkSize, toBlock);
      
      try {
        const scanConfig: ScanConfig = {
          fromBlock: from,
          toBlock: to,
          range: to - from + 1,
        };

        const { logs } = await this.scanBridgeEvents(cfg, scanConfig);
        processed += logs.length;

        // Return logs for processing by EventProcessor
        // Actual processing would be handled by the calling service
        
      } catch (err) {
        this.logger.error(`Backfill query failed blocks ${from}-${to}:`, err);
        failed++;
      }
    }

    return { processed, failed, skipped: 0 };
  }

  /**
   * Parse một log event
   */
  parseEvent(log: ethers.Log): { name: string; args: any } | null {
    try {
      const iface = new ethers.Interface(BRIDGE_ABI);
      const parsed = iface.parseLog({
        topics: log.topics as string[],
        data: log.data,
      });

      return parsed ? { name: parsed.name, args: parsed.args } : null;
    } catch (e) {
      this.logger.debug(`Failed to parse log: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Lấy logs với retry mechanism
   */
  async getLogsWithRetry(
    cfg: BridgeConfig,
    filter: any,
    retries = 3,
    delayMs = 1000
  ): Promise<ethers.Log[]> {
    const provider = this.connectionManager.getProvider(cfg);
    
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const logs = await provider.getLogs(filter);
        this.connectionManager.updateConnectionHealth(
          `${cfg.chainId}:${cfg.rpcUrl}`,
          true
        );
        return logs;
      } catch (e) {
        this.connectionManager.updateConnectionHealth(
          `${cfg.chainId}:${cfg.rpcUrl}`,
          false
        );
        
        if (attempt === retries) throw e;
        
        await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
      }
    }
    return [];
  }

  /**
   * Tính toán scan config dựa trên lastBlock và latest block
   */
  async calculateScanConfig(cfg: BridgeConfig): Promise<ScanConfig | null> {
    try {
      const latest = await this.connectionManager.getLatestBlock(cfg);
      if (latest === null) return null;

      const range = Number(process.env.SCAN_RANGE_BLOCKS || 1000);
      let fromBlock: number;

      if (cfg.lastBlock !== undefined) {
        fromBlock = cfg.lastBlock + 1;
      } else if (cfg.startBlock !== undefined) {
        fromBlock = cfg.startBlock;
      } else {
        fromBlock = Math.max(0, latest - range);
      }

      if (fromBlock > latest) return null;

      return {
        fromBlock,
        toBlock: latest,
        range: latest - fromBlock + 1,
      };
    } catch (e) {
      this.logger.error(`Failed to calculate scan config for ${cfg.address}:`, e);
      return null;
    }
  }

  /**
   * Lấy tất cả event topics của bridge contract
   */
  private getBridgeEventTopics(): string[] {
    const iface = new ethers.Interface(BRIDGE_ABI);
    
    const eventNames = [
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
      'OwnershipTransferred',
      'Paused',
      'Unpaused',
      'TokenMappingRegistered',
    ];

    return eventNames
      .map((name) => {
        try {
          const event = iface.getEvent(name);
          return event ? event.topicHash : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean) as string[];
  }
}