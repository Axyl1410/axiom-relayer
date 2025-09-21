import { Injectable, Logger } from '@nestjs/common';
import { ethers } from 'ethers';
import { BridgeConfig, EventProcessingResult } from '../types/bridge.types';
import { EventStorageService } from './event-storage.service';
import { ActionLinkerService } from './action-linker.service';

@Injectable()
export class EventProcessorService {
  private readonly logger = new Logger(EventProcessorService.name);

  constructor(
    private readonly eventStorage: EventStorageService,
    private readonly actionLinker: ActionLinkerService
  ) {}

  /**
   * Process một event đã được parsed
   */
  async processEvent(
    cfg: BridgeConfig,
    eventName: string,
    args: any,
    log: ethers.Log
  ): Promise<void> {
    // Check if already processed
    const isNewLog = await this.eventStorage.markProcessedLog(
      cfg,
      log.transactionHash,
      log.index,
      log.blockNumber
    );

    if (!isNewLog) {
      return; // Already processed
    }

    const evt = {
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    };

    try {
      await this.routeEventToHandler(cfg, eventName, args, evt);
    } catch (e) {
      this.logger.error(
        `Error processing ${eventName} event: ${(e as Error).message}`
      );
      throw e;
    }
  }

  /**
   * Process multiple events
   */
  async processEvents(
    cfg: BridgeConfig,
    events: Array<{ name: string; args: any; log: ethers.Log }>
  ): Promise<EventProcessingResult> {
    let processed = 0;
    let failed = 0;
    let skipped = 0;

    for (const event of events) {
      try {
        await this.processEvent(cfg, event.name, event.args, event.log);
        processed++;
      } catch (e) {
        this.logger.error(`Failed to process event ${event.name}:`, e);
        failed++;
      }
    }

    return { processed, failed, skipped };
  }

  /**
   * Route event to appropriate handler
   */
  private async routeEventToHandler(
    cfg: BridgeConfig,
    eventName: string,
    args: any,
    evt: any
  ): Promise<void> {
    switch (eventName) {
      case 'Locked':
        await this.handleLocked(cfg, args, evt);
        break;
      case 'BurnInitiated':
        await this.handleBurnInitiated(cfg, args, evt);
        break;
      case 'MintExecuted':
        await this.eventStorage.storeMintExecuted(cfg, args, evt);
        break;
      case 'ReleaseExecuted':
        await this.eventStorage.storeReleaseExecuted(cfg, args, evt);
        break;
      case 'ActionProposed':
        await this.handleActionProposed(cfg, args, evt);
        break;
      case 'ActionApproved':
        await this.eventStorage.storeActionApproved(cfg, args, evt);
        break;
      case 'ActionExecuted':
        await this.eventStorage.storeActionExecuted(cfg, args, evt);
        break;
      case 'ActionCanceled':
        await this.eventStorage.storeActionCanceled(cfg, args, evt);
        break;
      case 'TimelockUpdated':
        await this.eventStorage.storeTimelockUpdated(cfg, args, evt);
        break;
      case 'EmergencyPause':
        await this.eventStorage.storeEmergencyPause(cfg, args, evt);
        break;
      case 'WrappedTokenDeployed':
        await this.eventStorage.storeWrappedTokenDeployed(cfg, args, evt);
        break;
      case 'SignersUpdated':
        await this.eventStorage.storeSignersUpdated(cfg, args, evt);
        break;
      case 'OwnershipTransferred':
        await this.handleOwnershipTransferred(cfg, args, evt);
        break;
      case 'Paused':
        await this.handlePaused(cfg, args, evt);
        break;
      case 'Unpaused':
        await this.handleUnpaused(cfg, args, evt);
        break;
      case 'TokenMappingRegistered':
        await this.handleTokenMappingRegistered(cfg, args, evt);
        break;
      default:
        this.logger.debug(`Unknown event: ${eventName}`);
    }
  }

  /**
   * Handle Locked event with action linking
   */
  private async handleLocked(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [depositId] = args;
    const depositIdLc = this.lc(depositId);
    const expectedActionId = this.actionLinker.computeActionId(0, depositIdLc);

    // Store event
    await this.eventStorage.storeLocked(cfg, args, evt, expectedActionId);

    // Attempt to link with action
    if (expectedActionId) {
      const linked = await this.actionLinker.linkOriginToAction(expectedActionId, depositIdLc);
      if (!linked) {
        this.actionLinker.scheduleLinkRetry('origin', expectedActionId, depositIdLc);
      }
    }
  }

  /**
   * Handle BurnInitiated event with action linking
   */
  private async handleBurnInitiated(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [burnId] = args;
    const burnIdLc = this.lc(burnId);
    const expectedActionId = this.actionLinker.computeActionId(1, burnIdLc);

    // Store event
    await this.eventStorage.storeBurnInitiated(cfg, args, evt, expectedActionId);

    // Attempt to link with action
    if (expectedActionId) {
      const linked = await this.actionLinker.linkOriginToAction(expectedActionId, burnIdLc);
      if (!linked) {
        this.actionLinker.scheduleLinkRetry('origin', expectedActionId, burnIdLc);
      }
    }
  }

  /**
   * Handle ActionProposed event with reverse linking
   */
  private async handleActionProposed(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [actionId] = args;
    const actionIdLc = this.lc(actionId);

    // Store event
    await this.eventStorage.storeActionProposed(cfg, args, evt);

    // Try reverse linking
    const linked = await this.actionLinker.reverseLinkAction(actionIdLc);
    if (!linked) {
      this.actionLinker.scheduleLinkRetry('action', actionIdLc);
    }
  }

  /**
   * Handle administrative events (just logging for now)
   */
  private async handleOwnershipTransferred(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [previousOwner, newOwner] = args;
    this.logger.log(
      `OwnershipTransferred: ${previousOwner} -> ${newOwner} on ${cfg.address}:${cfg.chainId}`
    );
  }

  private async handlePaused(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [account] = args;
    this.logger.log(`Paused by account: ${account} on ${cfg.address}:${cfg.chainId}`);
  }

  private async handleUnpaused(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [account] = args;
    this.logger.log(`Unpaused by account: ${account} on ${cfg.address}:${cfg.chainId}`);
  }

  private async handleTokenMappingRegistered(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    const [wrapped, original] = args;
    this.logger.log(
      `TokenMappingRegistered: wrapped=${wrapped}, original=${original} on ${cfg.address}:${cfg.chainId}`
    );
  }

  /**
   * Helper to normalize strings to lowercase
   */
  private lc(v: any): string {
    if (v === null || v === undefined) return '';
    return String(v).toLowerCase();
  }
}