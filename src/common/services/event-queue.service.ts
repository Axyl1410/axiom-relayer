/* eslint-disable */

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import {
  QueueConfig,
  QueueItem,
  QueuePriority,
  QueueProcessor,
} from '../types/queue.types';

@Injectable()
export class EventQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(EventQueueService.name);
  private queue: QueueItem[] = [];
  private processing = false;
  private stopped = false;
  private processingInterval?: NodeJS.Timeout;
  private processors = new Map<string, QueueProcessor>();

  private config: QueueConfig = {
    maxConcurrency: Number(process.env.QUEUE_MAX_CONCURRENCY || 5),
    retryDelay: Number(process.env.QUEUE_RETRY_DELAY_MS || 2000),
    maxRetries: Number(process.env.QUEUE_MAX_RETRIES || 10),
    processingTimeout: Number(process.env.QUEUE_PROCESSING_TIMEOUT_MS || 30000),
  };

  constructor() {
    // Start processing queue every 1 second
    this.processingInterval = setInterval(() => {
      if (!this.processing && !this.stopped) {
        this.processQueue().catch((err) =>
          this.logger.error('Queue processing failed:', err),
        );
      }
    }, 1000).unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
    }

    // Wait for current processing to complete
    let attempts = 0;
    while (this.processing && attempts < 30) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      attempts++;
    }

    this.logger.log('EventQueueService shutdown complete');
  }

  registerProcessor(type: string, processor: QueueProcessor) {
    this.processors.set(type, processor);
    this.logger.log(`Registered processor for type: ${type}`);
  }

  async enqueue(
    type: string,
    data: any,
    priority: QueuePriority = QueuePriority.NORMAL,
    delay: number = 0,
  ): Promise<string> {
    const id = `${type}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const scheduledAt = new Date(Date.now() + delay);

    const item: QueueItem = {
      id,
      type: type as any,
      priority,
      data,
      retryCount: 0,
      maxRetries: this.config.maxRetries,
      createdAt: new Date(),
      scheduledAt,
    };

    // Insert in priority order (higher priority first)
    const insertIndex = this.queue.findIndex((q) => q.priority < priority);
    if (insertIndex === -1) {
      this.queue.push(item);
    } else {
      this.queue.splice(insertIndex, 0, item);
    }

    this.logger.debug(
      `Enqueued item ${id} with priority ${priority}, queue size: ${this.queue.length}`,
    );
    return id;
  }

  private async processQueue() {
    if (this.stopped || this.processing) return;

    this.processing = true;
    const now = Date.now();

    try {
      // Get items ready for processing (scheduled time has passed)
      const readyItems = this.queue.filter(
        (item) => item.scheduledAt.getTime() <= now,
      );

      if (readyItems.length === 0) {
        return;
      }

      // Process up to maxConcurrency items concurrently
      const itemsToProcess = readyItems.slice(0, this.config.maxConcurrency);

      this.logger.debug(`Processing ${itemsToProcess.length} items from queue`);

      const promises = itemsToProcess.map((item) => this.processItem(item));
      await Promise.allSettled(promises);
    } catch (error) {
      this.logger.error('Queue processing error:', error);
    } finally {
      this.processing = false;
    }
  }

  private async processItem(item: QueueItem): Promise<void> {
    const processor = this.processors.get(item.type);
    if (!processor) {
      this.logger.warn(
        `No processor found for type: ${item.type}, removing item ${item.id}`,
      );
      this.removeFromQueue(item.id);
      return;
    }

    try {
      this.logger.debug(
        `Processing item ${item.id} (attempt ${item.retryCount + 1})`,
      );

      const timeoutPromise = new Promise<boolean>((_, reject) =>
        setTimeout(
          () => reject(new Error('Processing timeout')),
          this.config.processingTimeout,
        ),
      );

      const processingPromise = processor.process(item);
      const success = await Promise.race([processingPromise, timeoutPromise]);

      if (success) {
        this.logger.debug(`Successfully processed item ${item.id}`);
        this.removeFromQueue(item.id);
      } else {
        await this.handleProcessingFailure(item, 'Processing returned false');
      }
    } catch (error) {
      await this.handleProcessingFailure(item, (error as Error).message);
    }
  }

  private async handleProcessingFailure(item: QueueItem, reason: string) {
    item.retryCount++;

    this.logger.warn(
      `Processing failed for item ${item.id} (attempt ${item.retryCount}/${item.maxRetries}): ${reason}`,
    );

    if (item.retryCount >= item.maxRetries) {
      this.logger.error(
        `Max retries exceeded for item ${item.id}, removing from queue`,
      );
      this.removeFromQueue(item.id);
      return;
    }

    // Schedule retry with exponential backoff
    const retryDelay =
      this.config.retryDelay * Math.pow(2, item.retryCount - 1);
    item.scheduledAt = new Date(Date.now() + retryDelay);

    this.logger.debug(`Scheduled retry for item ${item.id} in ${retryDelay}ms`);
  }

  private removeFromQueue(itemId: string) {
    const index = this.queue.findIndex((item) => item.id === itemId);
    if (index !== -1) {
      this.queue.splice(index, 1);
      this.logger.debug(
        `Removed item ${itemId} from queue, remaining: ${this.queue.length}`,
      );
    }
  }

  getQueueStatus() {
    const statusByType = new Map<string, number>();
    this.queue.forEach((item) => {
      const count = statusByType.get(item.type) || 0;
      statusByType.set(item.type, count + 1);
    });

    return {
      totalItems: this.queue.length,
      processing: this.processing,
      itemsByType: Object.fromEntries(statusByType),
      oldestItem:
        this.queue.length > 0
          ? this.queue[this.queue.length - 1].createdAt
          : null,
    };
  }

  // For debugging and monitoring
  getQueueItems(limit: number = 50) {
    return this.queue.slice(0, limit).map((item) => ({
      id: item.id,
      type: item.type,
      priority: item.priority,
      retryCount: item.retryCount,
      createdAt: item.createdAt,
      scheduledAt: item.scheduledAt,
    }));
  }
}
