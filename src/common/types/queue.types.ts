export interface QueueItem {
  id: string;
  type: string;
  priority: number;
  data: any;
  retryCount: number;
  maxRetries: number;
  createdAt: Date;
  scheduledAt: Date;
}

export interface QueueProcessor {
  process(item: QueueItem): Promise<boolean>;
}

export interface QueueConfig {
  maxConcurrency: number;
  retryDelay: number;
  maxRetries: number;
  processingTimeout: number;
}

export enum QueueItemType {
  LOCKED_EVENT = 'locked_event',
  BURN_INITIATED_EVENT = 'burn_initiated_event',
  ACTION_PROPOSED_EVENT = 'action_proposed_event',
  ACTION_APPROVED_EVENT = 'action_approved_event',
  ACTION_EXECUTED_EVENT = 'action_executed_event',
  ACTION_CANCELED_EVENT = 'action_canceled_event',
}

export enum QueuePriority {
  LOW = 1,
  NORMAL = 5,
  HIGH = 10,
  CRITICAL = 20,
}
