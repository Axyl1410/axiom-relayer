/* eslint-disable */

import { Injectable, Logger } from '@nestjs/common';

export interface LogContext {
  actionId?: string;
  originId?: string;
  bridgeAddress?: string;
  chainId?: number;
  txHash?: string;
  blockNumber?: number;
  retryAttempt?: number;
  maxRetries?: number;
  errorCode?: string;
  duration?: number;
  [key: string]: any;
}

export enum LogLevel {
  ERROR = 'error',
  WARN = 'warn',
  INFO = 'info',
  DEBUG = 'debug',
}

export enum ErrorCode {
  ORIGIN_NOT_FOUND = 'ORIGIN_NOT_FOUND',
  ACTION_NOT_FOUND = 'ACTION_NOT_FOUND',
  EXPECTED_ACTION_ID_MISMATCH = 'EXPECTED_ACTION_ID_MISMATCH',
  DATABASE_ERROR = 'DATABASE_ERROR',
  RPC_ERROR = 'RPC_ERROR',
  COMPUTATION_ERROR = 'COMPUTATION_ERROR',
  TIMEOUT_ERROR = 'TIMEOUT_ERROR',
  CONNECTION_UNHEALTHY = 'CONNECTION_UNHEALTHY',
  QUEUE_PROCESSING_ERROR = 'QUEUE_PROCESSING_ERROR',
}

@Injectable()
export class StructuredLoggerService {
  private readonly logger = new Logger(StructuredLoggerService.name);

  private formatMessage(message: string, context?: LogContext): string {
    if (!context || Object.keys(context).length === 0) {
      return message;
    }

    const contextStr = Object.entries(context)
      .filter(([_, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');

    return `${message} | ${contextStr}`;
  }

  logLinkAttempt(
    type: 'origin' | 'action',
    actionId: string,
    originId?: string,
    success: boolean = false,
    reason?: string,
    context?: LogContext,
  ) {
    const baseContext: LogContext = {
      actionId,
      originId,
      ...context,
    };

    if (success) {
      this.info(
        `Link ${type} successful: ${actionId}${originId ? ` -> ${originId}` : ''}`,
        baseContext,
      );
    } else {
      this.warn(
        `Link ${type} failed: ${actionId}${originId ? ` -> ${originId}` : ''} - ${reason || 'Unknown reason'}`,
        { ...baseContext, errorCode: this.inferErrorCode(reason) },
      );
    }
  }

  logRetryScheduled(
    type: 'origin' | 'action',
    actionId: string,
    originId: string | undefined,
    attempt: number,
    maxAttempts: number,
    delayMs: number,
    reason?: string,
    context?: LogContext,
  ) {
    this.info(
      `Retry scheduled for ${type} link: ${actionId}${originId ? ` -> ${originId}` : ''} (${attempt}/${maxAttempts}) in ${delayMs}ms`,
      {
        actionId,
        originId,
        retryAttempt: attempt,
        maxRetries: maxAttempts,
        errorCode: this.inferErrorCode(reason),
        ...context,
      },
    );
  }

  logRetryExhausted(
    type: 'origin' | 'action',
    actionId: string,
    originId: string | undefined,
    attempts: number,
    reason?: string,
    context?: LogContext,
  ) {
    this.error(
      `Retry exhausted for ${type} link: ${actionId}${originId ? ` -> ${originId}` : ''} after ${attempts} attempts`,
      {
        actionId,
        originId,
        retryAttempt: attempts,
        errorCode: this.inferErrorCode(reason),
        ...context,
      },
    );
  }

  logConnectionHealth(
    connectionKey: string,
    isHealthy: boolean,
    consecutiveFailures: number,
    lastSuccessfulCall: Date,
    context?: LogContext,
  ) {
    const level = isHealthy ? LogLevel.DEBUG : LogLevel.WARN;
    const message = `Connection health: ${connectionKey} - ${isHealthy ? 'HEALTHY' : 'UNHEALTHY'} (failures: ${consecutiveFailures})`;

    this.log(level, message, {
      connectionKey,
      isHealthy,
      consecutiveFailures,
      lastSuccessfulCall: lastSuccessfulCall.toISOString(),
      ...context,
    });
  }

  logActionIdComputation(
    type: number,
    originId: string,
    computedActionId: string,
    success: boolean = true,
    context?: LogContext,
  ) {
    const message = `ActionId computation: type=${type}, originId=${originId} -> ${computedActionId}`;

    if (success) {
      this.debug(message, { type, originId, computedActionId, ...context });
    } else {
      this.error(`${message} - FAILED`, {
        type,
        originId,
        computedActionId,
        errorCode: ErrorCode.COMPUTATION_ERROR,
        ...context,
      });
    }
  }

  logEventProcessing(
    eventName: string,
    eventData: any,
    processingTimeMs: number,
    success: boolean = true,
    error?: string,
    context?: LogContext,
  ) {
    const message = `Event processing: ${eventName} (${processingTimeMs}ms)`;

    if (success) {
      this.info(message, {
        eventName,
        duration: processingTimeMs,
        ...context,
      });
    } else {
      this.error(`${message} - FAILED: ${error}`, {
        eventName,
        duration: processingTimeMs,
        errorCode: this.inferErrorCode(error),
        ...context,
      });
    }
  }

  inferErrorCode(reason?: string): ErrorCode | undefined {
    if (!reason) return undefined;

    const lowerReason = reason.toLowerCase();

    if (lowerReason.includes('origin') && lowerReason.includes('not found')) {
      return ErrorCode.ORIGIN_NOT_FOUND;
    }
    if (lowerReason.includes('action') && lowerReason.includes('not found')) {
      return ErrorCode.ACTION_NOT_FOUND;
    }
    if (lowerReason.includes('expected') && lowerReason.includes('mismatch')) {
      return ErrorCode.EXPECTED_ACTION_ID_MISMATCH;
    }
    if (lowerReason.includes('database') || lowerReason.includes('prisma')) {
      return ErrorCode.DATABASE_ERROR;
    }
    if (lowerReason.includes('rpc') || lowerReason.includes('provider')) {
      return ErrorCode.RPC_ERROR;
    }
    if (lowerReason.includes('timeout')) {
      return ErrorCode.TIMEOUT_ERROR;
    }
    if (
      lowerReason.includes('unhealthy') ||
      lowerReason.includes('connection')
    ) {
      return ErrorCode.CONNECTION_UNHEALTHY;
    }

    return undefined;
  }

  private log(level: LogLevel, message: string, context?: LogContext) {
    const formattedMessage = this.formatMessage(message, context);

    switch (level) {
      case LogLevel.ERROR:
        this.logger.error(formattedMessage);
        break;
      case LogLevel.WARN:
        this.logger.warn(formattedMessage);
        break;
      case LogLevel.INFO:
        this.logger.log(formattedMessage);
        break;
      case LogLevel.DEBUG:
        this.logger.debug(formattedMessage);
        break;
    }
  }

  error(message: string, context?: LogContext) {
    this.log(LogLevel.ERROR, message, context);
  }

  warn(message: string, context?: LogContext) {
    this.log(LogLevel.WARN, message, context);
  }

  info(message: string, context?: LogContext) {
    this.log(LogLevel.INFO, message, context);
  }

  debug(message: string, context?: LogContext) {
    this.log(LogLevel.DEBUG, message, context);
  }
}
