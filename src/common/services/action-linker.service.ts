import { Injectable, Logger } from '@nestjs/common';
import { ethers } from 'ethers';
import { PrismaService } from '../../database/prisma/prisma.service';
import { ActionLinkResult } from '../types/bridge.types';

@Injectable()
export class ActionLinkerService {
  private readonly logger = new Logger(ActionLinkerService.name);
  
  // Retry buffers for eventual consistency between origin and action events
  private pendingLinkRetryCounts = new Map<string, number>();
  private pendingReverseLinkRetryCounts = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Compute deterministic actionId off-chain replicating BridgeIdLib.actionId(uint8,bytes32)
   */
  computeActionId(type: number, originId: string): string {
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
          [prefix, type, normalizedOriginId]
        )
      );
      
      const result = id.toLowerCase();
      this.logger.debug(
        `computeActionId: type=${type}, originId=${originId} -> normalized=${normalizedOriginId} -> actionId=${result}`
      );
      return result;
    } catch (e) {
      this.logger.error(
        `computeActionId failed: type=${type}, originId=${originId}`,
        e as any
      );
      return '';
    }
  }

  /**
   * Attempt to link an origin deposit/burn to an existing action
   */
  async linkOriginToAction(expectedActionId: string, originId: string): Promise<boolean> {
    try {
      const action = await this.prisma.action.findUnique({
        where: { actionId: this.lc(expectedActionId) },
      });
      
      if (!action) {
        this.logger.debug(
          `linkOriginToAction: action not found ${expectedActionId}`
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
          `linkOriginToAction: found lock for ${originId}, chains: ${sourceChainId}->${targetChainId}`
        );
      }
      
      const burn = await this.prisma.burnInitiatedEvent.findUnique({
        where: { burnId: this.lc(originId) },
      });
      
      if (burn) {
        sourceChainId = burn.sourceChainId;
        targetChainId = burn.targetChainId;
        this.logger.debug(
          `linkOriginToAction: found burn for ${originId}, chains: ${sourceChainId}->${targetChainId}`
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
        `linkOriginToAction: linked ${expectedActionId} to origin ${originId}`
      );
      return true;
    } catch (e) {
      this.logger.error('linkOriginToAction failed', e as any);
      return false;
    }
  }

  /**
   * When an action arrives, see if any origins predict this actionId and link
   */
  async reverseLinkAction(actionId: string): Promise<boolean> {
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
          `reverseLinkAction: no origin found for action ${actionId}`
        );
        return false;
      }
      
      const sourceChainId = lock?.sourceChainId ?? burn?.sourceChainId;
      const targetChainId = lock?.targetChainId ?? burn?.targetChainId;

      this.logger.debug(
        `reverseLinkAction: linking action ${actionId} to origin ${origin}, chains: ${sourceChainId}->${targetChainId}`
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
        `reverseLinkAction: successfully linked ${actionId} to origin ${origin}`
      );
      return true;
    } catch (e) {
      this.logger.error('reverseLinkAction failed', e as any);
      return false;
    }
  }

  /**
   * Schedule retry for linking operations
   */
  scheduleLinkRetry(
    kind: 'origin' | 'action',
    actionId: string,
    originId?: string
  ): void {
    const key = kind === 'origin' ? `${actionId}:${originId}` : actionId;
    const counterMap =
      kind === 'origin'
        ? this.pendingLinkRetryCounts
        : this.pendingReverseLinkRetryCounts;
    
    const attempt = (counterMap.get(key) || 0) + 1;
    const max = Number(process.env.LINK_RETRY_MAX_ATTEMPTS || 5);
    
    if (attempt > max) {
      this.logger.warn(
        `Link retry exhausted (${attempt - 1}/${max}) for ${kind} key=${key}`
      );
      counterMap.delete(key);
      return;
    }
    
    counterMap.set(key, attempt);
    const baseDelay = Number(process.env.LINK_RETRY_BASE_DELAY_MS || 1500);
    const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), 30000);
    
    setTimeout(async () => {
      try {
        if (kind === 'origin' && originId) {
          const linked = await this.linkOriginToAction(actionId, originId);
          if (linked) {
            counterMap.delete(key);
            return;
          }
        } else {
          const linked = await this.reverseLinkAction(actionId);
          if (linked) {
            counterMap.delete(key);
            return;
          }
        }
        // schedule next
        this.scheduleLinkRetry(kind, actionId, originId);
      } catch (e) {
        this.logger.debug(
          `scheduleLinkRetry error for ${key}: ${(e as Error).message}`
        );
        this.scheduleLinkRetry(kind, actionId, originId);
      }
    }, delay).unref?.();
  }

  /**
   * Function to re-link actions that may have failed due to actionId computation issues
   */
  async repairActionLinks(): Promise<ActionLinkResult & { totalUnlinked: number; repaired: number; failed: number }> {
    try {
      this.logger.log('Starting action link repair process...');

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
              `Repaired action ${action.actionId} -> origin ${updated.originId}`
            );
          }
        } catch (e) {
          this.logger.warn(
            `Failed to repair action ${action.actionId}: ${(e as Error).message}`
          );
        }
      }

      this.logger.log(
        `Repair completed: ${repairedCount}/${unlinkedActions.length} actions repaired`
      );

      return {
        success: true,
        totalUnlinked: unlinkedActions.length,
        repaired: repairedCount,
        failed: unlinkedActions.length - repairedCount,
      };
    } catch (e) {
      this.logger.error(`repairActionLinks failed: ${(e as Error).message}`);
      return {
        success: false,
        error: (e as Error).message,
        totalUnlinked: 0,
        repaired: 0,
        failed: 0,
      };
    }
  }

  /**
   * Function to regenerate expectedActionId for all origin events
   */
  async regenerateExpectedActionIds(): Promise<{
    lockedEventsUpdated: number;
    burnEventsUpdated: number;
    repairResult: ActionLinkResult;
  }> {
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
            `Updated LockedEvent ${event.depositId}: ${event.expectedActionId} -> ${newExpectedActionId}`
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
            `Updated BurnInitiatedEvent ${event.burnId}: ${event.expectedActionId} -> ${newExpectedActionId}`
          );
        }
      }

      this.logger.log(
        `Regeneration completed: ${lockedUpdated} locked events, ${burnUpdated} burn events updated`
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
        `regenerateExpectedActionIds failed: ${(e as Error).message}`
      );
      return {
        lockedEventsUpdated: 0,
        burnEventsUpdated: 0,
        repairResult: {
          success: false,
          error: (e as Error).message,
        },
      };
    }
  }

  /**
   * Helper to normalize strings to lowercase
   */
  private lc(v: any): string {
    if (v === null || v === undefined) return '';
    return String(v).toLowerCase();
  }
}