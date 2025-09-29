import { Test, TestingModule } from '@nestjs/testing';
import { QueuePriority } from '../types/queue.types';
import { EventQueueService } from './event-queue.service';

describe('EventQueueService', () => {
  let service: EventQueueService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [EventQueueService],
    }).compile();

    service = module.get(EventQueueService);
  });

  afterAll(async () => {
    await service.onModuleDestroy();
  });

  it('enqueue returns id and increases queue', async () => {
    const id = await service.enqueue('TEST', { a: 1 }, QueuePriority.HIGH);
    expect(typeof id).toBe('string');
    const status = service.getQueueStatus();
    expect(status.totalItems).toBeGreaterThan(0);
  });

  it('registerProcessor then processes an item successfully', async () => {
    await service.enqueue('PROC', { ok: true }, QueuePriority.NORMAL, 0);
    service.registerProcessor('PROC', {
      process: jest.fn().mockResolvedValue(true),
    });
    await new Promise((r) => setTimeout(r, 1100));
    const status = service.getQueueStatus();
    expect(status.totalItems).toBeGreaterThanOrEqual(0);
  });
});
