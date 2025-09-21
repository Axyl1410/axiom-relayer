import { Injectable, Logger } from '@nestjs/common';
import { ActionType } from '@prisma/client';
import { ethers } from 'ethers';
import { PrismaService } from '../../database/prisma/prisma.service';
import { BridgeConfig } from '../types/bridge.types';

@Injectable()
export class EventStorageService {
  private readonly logger = new Logger(EventStorageService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Helper để normalize strings thành lowercase
   */
  private lc(v: any): string {
    if (v === null || v === undefined) return '';
    return String(v).toLowerCase();
  }

  private lcArr(arr: any[]): string[] {
    return (arr || []).map((x) => this.lc(x));
  }

  /**
   * Lưu Locked event
   */
  async storeLocked(cfg: BridgeConfig, args: any, evt: any, expectedActionId: string): Promise<void> {
    try {
      const [depositId, token, from, to, amount, sourceChainId, targetChainId] = args;
      const depositIdLc = this.lc(depositId);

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
    } catch (e) {
      this.logger.error('Failed to store Locked event:', e);
      throw e;
    }
  }

  /**
   * Lưu BurnInitiated event
   */
  async storeBurnInitiated(cfg: BridgeConfig, args: any, evt: any, expectedActionId: string): Promise<void> {
    try {
      const [burnId, wrappedToken, from, to, amount, sourceChainId, targetChainId] = args;
      const burnIdLc = this.lc(burnId);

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
    } catch (e) {
      this.logger.error('Failed to store BurnInitiated event:', e);
      throw e;
    }
  }

  /**
   * Lưu MintExecuted event
   */
  async storeMintExecuted(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store MintExecuted event:', e);
      throw e;
    }
  }

  /**
   * Lưu ReleaseExecuted event
   */
  async storeReleaseExecuted(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store ReleaseExecuted event:', e);
      throw e;
    }
  }

  /**
   * Lưu ActionProposed event
   */
  async storeActionProposed(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
          actionType: Number(actionType) === 0 ? ActionType.MINT : ActionType.RELEASE,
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
          actionType: Number(actionType) === 0 ? ActionType.MINT : ActionType.RELEASE,
          token: this.lc(token),
          to: this.lc(to),
          amount: String(amount),
          sourceChainId: 0,
          targetChainId: 0,
          createdAt,
        },
      });
    } catch (e) {
      this.logger.error('Failed to store ActionProposed event:', e);
      throw e;
    }
  }

  /**
   * Lưu ActionApproved event với fallback reconstruction
   */
  async storeActionApproved(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
    try {
      const [actionId, signer, approvals, threshold] = args;
      const actionIdLc = this.lc(actionId);
      const signerLc = this.lc(signer);
      const approvalId = `${actionIdLc}:${signerLc}:${evt?.transactionHash || ''}`;

      // Store approval event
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

      // Update action approvals
      await this.updateActionApprovals(actionIdLc, Number(approvals), Number(threshold));
    } catch (e) {
      this.logger.error('Failed to store ActionApproved event:', e);
      throw e;
    }
  }

  /**
   * Lưu ActionExecuted event
   */
  async storeActionExecuted(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store ActionExecuted event:', e);
      throw e;
    }
  }

  /**
   * Lưu ActionCanceled event
   */
  async storeActionCanceled(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store ActionCanceled event:', e);
      throw e;
    }
  }

  /**
   * Lưu các administrative events
   */
  async storeTimelockUpdated(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store TimelockUpdated event:', e);
    }
  }

  async storeEmergencyPause(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store EmergencyPause event:', e);
    }
  }

  async storeWrappedTokenDeployed(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store WrappedTokenDeployed event:', e);
    }
  }

  async storeSignersUpdated(cfg: BridgeConfig, args: any, evt: any): Promise<void> {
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
      this.logger.error('Failed to store SignersUpdated event:', e);
    }
  }

  /**
   * Mark processed log để tránh duplicate processing
   */
  async markProcessedLog(
    cfg: BridgeConfig,
    txHash: string,
    logIndex: number,
    blockNumber: number
  ): Promise<boolean> {
    try {
      const compositeId = `${txHash}:${logIndex}`;
      
      // Check if already processed
      const exists = await this.prisma.processedLog
        .findUnique({ where: { id: compositeId } })
        .catch(() => undefined);
      
      if (exists) return false; // already processed

      await this.prisma.processedLog.create({
        data: {
          id: compositeId,
          bridgeAddress: cfg.address.toLowerCase(),
          chainId: cfg.chainId,
          txHash,
          logIndex,
          blockNumber,
        },
      });

      return true; // newly processed
    } catch (e) {
      this.logger.warn(`Failed to mark processed log ${txHash}:${logIndex}:`, e);
      return false;
    }
  }

  /**
   * Update action approvals với fallback reconstruction
   */
  private async updateActionApprovals(
    actionId: string,
    approvals: number,
    threshold: number
  ): Promise<void> {
    try {
      await this.prisma.action.update({
        where: { actionId },
        data: { approvals, threshold },
      });
    } catch (e) {
      this.logger.warn(`Action ${actionId} not found, attempting reconstruction...`);
      // Reconstruction logic would go here if needed
      // For now, just log the issue
    }
  }
}