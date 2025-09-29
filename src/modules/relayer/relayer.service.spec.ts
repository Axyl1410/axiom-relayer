/* eslint-disable */

import { Test, TestingModule } from '@nestjs/testing';
import { ethers } from 'ethers';
import { AlertingService } from '../../common/services/alerting.service';
import { EventQueueService } from '../../common/services/event-queue.service';
import { StructuredLoggerService } from '../../common/services/structured-logger.service';
import { PrismaService } from '../../database/prisma/prisma.service';
import { RelayerService } from './relayer.service';

describe('RelayerService', () => {
  let service: RelayerService;
  let prismaService: PrismaService;
  let eventQueueService: EventQueueService;
  let structuredLoggerService: StructuredLoggerService;
  let alertingService: AlertingService;

  const mockPrismaService = {
    bridgeDeployment: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      findMany: jest.fn(),
    },
    action: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    lockedEvent: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      upsert: jest.fn(),
    },
    burnInitiatedEvent: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      upsert: jest.fn(),
    },
  };

  const mockEventQueueService = {
    registerProcessor: jest.fn(),
    enqueue: jest.fn(),
    getQueueStatus: jest.fn().mockReturnValue({
      totalItems: 0,
      processing: false,
      itemsByType: {},
      oldestItem: null,
    }),
  };

  const mockStructuredLoggerService = {
    logLinkAttempt: jest.fn(),
    logRetryScheduled: jest.fn(),
    logRetryExhausted: jest.fn(),
    logConnectionHealth: jest.fn(),
    logActionIdComputation: jest.fn(),
    logEventProcessing: jest.fn(),
    inferErrorCode: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  };

  const mockAlertingService = {
    sendAlert: jest.fn(),
    alertConnectionUnhealthy: jest.fn(),
    alertLinkRetryExhausted: jest.fn(),
    alertQueueOverload: jest.fn(),
    alertHighUnlinkedActions: jest.fn(),
    alertDatabaseError: jest.fn(),
    alertRpcError: jest.fn(),
    getAlertingStatus: jest.fn().mockReturnValue({
      enabled: false,
      configured: {},
      cooldownMs: 300000,
      activeAlerts: 0,
      lastAlerts: [],
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RelayerService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: EventQueueService, useValue: mockEventQueueService },
        {
          provide: StructuredLoggerService,
          useValue: mockStructuredLoggerService,
        },
        { provide: AlertingService, useValue: mockAlertingService },
      ],
    }).compile();

    service = module.get<RelayerService>(RelayerService);
    prismaService = module.get<PrismaService>(PrismaService);
    eventQueueService = module.get<EventQueueService>(EventQueueService);
    structuredLoggerService = module.get<StructuredLoggerService>(
      StructuredLoggerService,
    );
    alertingService = module.get<AlertingService>(AlertingService);
  });

  describe('ActionId Computation', () => {
    it('should compute actionId correctly for MINT action (type 0)', () => {
      const originId =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const result = service.debugComputeActionId(0, originId);

      expect(result.type).toBe(0);
      expect(result.originId).toBe(originId);
      expect(result.computedActionId).toMatch(/^0x[a-f0-9]{64}$/);
      expect(result.prefix).toBe(ethers.id('ACTION'));
    });

    it('should compute actionId correctly for RELEASE action (type 1)', () => {
      const originId =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const result = service.debugComputeActionId(1, originId);

      expect(result.type).toBe(1);
      expect(result.originId).toBe(originId);
      expect(result.computedActionId).toMatch(/^0x[a-f0-9]{64}$/);
      expect(result.prefix).toBe(ethers.id('ACTION'));
    });

    it('should handle originId without 0x prefix', () => {
      const originIdWithoutPrefix =
        '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const originIdWithPrefix =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

      const result1 = service.debugComputeActionId(0, originIdWithoutPrefix);
      const result2 = service.debugComputeActionId(0, originIdWithPrefix);

      // Should produce the same result regardless of 0x prefix
      expect(result1.computedActionId).toBe(result2.computedActionId);
    });

    it('should handle short originId by padding', () => {
      const shortOriginId = '0x1234';
      const result = service.debugComputeActionId(0, shortOriginId);

      expect(result.computedActionId).toMatch(/^0x[a-f0-9]{64}$/);
      expect(result.computedActionId).not.toBe('');
    });

    it('should produce different actionIds for different types', () => {
      const originId =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

      const mintResult = service.debugComputeActionId(0, originId);
      const releaseResult = service.debugComputeActionId(1, originId);

      expect(mintResult.computedActionId).not.toBe(
        releaseResult.computedActionId,
      );
    });

    it('should produce different actionIds for different originIds', () => {
      const originId1 =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const originId2 =
        '0xfedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321';

      const result1 = service.debugComputeActionId(0, originId1);
      const result2 = service.debugComputeActionId(0, originId2);

      expect(result1.computedActionId).not.toBe(result2.computedActionId);
    });

    it('should be deterministic (same input produces same output)', () => {
      const originId =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

      const result1 = service.debugComputeActionId(0, originId);
      const result2 = service.debugComputeActionId(0, originId);

      expect(result1.computedActionId).toBe(result2.computedActionId);
    });

    it('should match ethers.js keccak256 computation', () => {
      const originId =
        '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const type = 0;

      // Manual computation using ethers
      const prefix = ethers.id('ACTION');
      const normalizedOriginId = originId.startsWith('0x')
        ? `0x${originId.slice(2).padStart(64, '0')}`
        : `0x${originId.padStart(64, '0')}`;

      const expectedActionId = ethers
        .keccak256(
          ethers.solidityPacked(
            ['bytes32', 'uint8', 'bytes32'],
            [prefix, type, normalizedOriginId],
          ),
        )
        .toLowerCase();

      const result = service.debugComputeActionId(type, originId);

      expect(result.computedActionId).toBe(expectedActionId);
    });
  });

  describe('Link Status Methods', () => {
    it('should return correct link status structure', async () => {
      // Mock database responses
      mockPrismaService.action.count
        .mockResolvedValueOnce(100) // total actions
        .mockResolvedValueOnce(80) // linked actions
        .mockResolvedValueOnce(15); // unlinked actions

      mockPrismaService.lockedEvent.count.mockResolvedValue(50);
      mockPrismaService.burnInitiatedEvent.count.mockResolvedValue(30);

      // Mock getOrphanedOriginsCount (private method result)
      jest
        .spyOn(service as any, 'getOrphanedOriginsCount')
        .mockResolvedValue(5);

      const result = await service.getLinkStatus();

      expect(result).toEqual({
        totalActions: 100,
        linkedActions: 80,
        unlinkedActions: 15,
        linkRate: 80,
        totalOrigins: 80, // 50 + 30
        orphanedOrigins: 5,
        retryQueues: {
          pendingOriginRetries: 0,
          pendingActionRetries: 0,
        },
        queueStatus: {
          totalItems: 0,
          processing: false,
          itemsByType: {},
          oldestItem: null,
        },
      });
    });

    it('should handle zero actions case', async () => {
      mockPrismaService.action.count
        .mockResolvedValueOnce(0) // total actions
        .mockResolvedValueOnce(0) // linked actions
        .mockResolvedValueOnce(0); // unlinked actions

      mockPrismaService.lockedEvent.count.mockResolvedValue(0);
      mockPrismaService.burnInitiatedEvent.count.mockResolvedValue(0);
      jest
        .spyOn(service as any, 'getOrphanedOriginsCount')
        .mockResolvedValue(0);

      const result = await service.getLinkStatus();

      expect(result.linkRate).toBe(0);
      expect(result.totalActions).toBe(0);
    });
  });

  describe('Unlinked Actions', () => {
    it('should return unlinked actions with analysis', async () => {
      const mockUnlinkedActions = [
        {
          actionId: '0xabc123',
          actionType: 'MINT',
          token: '0xtoken1',
          to: '0xrecipient1',
          amount: '1000',
          bridgeAddress: '0xbridge1',
          chainId: 1,
          createdAt: new Date('2024-01-01'),
          approvals: 2,
          threshold: 3,
        },
      ];

      mockPrismaService.action.findMany.mockResolvedValue(mockUnlinkedActions);

      // Mock findPotentialOrigins
      jest.spyOn(service as any, 'findPotentialOrigins').mockResolvedValue({
        lockEvents: [],
        burnEvents: [],
        total: 0,
      });

      const result = await service.getUnlinkedActions(10);

      expect(result.total).toBe(1);
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0].actionId).toBe('0xabc123');
      expect(result.actions[0].potentialOrigins.total).toBe(0);
      expect(result.actions[0].possibleReasons).toContain(
        'No matching origin events found',
      );
    });
  });
});

// Integration test for ActionId consistency
describe('RelayerService ActionId Integration', () => {
  it('should produce consistent actionIds across different scenarios', () => {
    // Test data from real bridge scenarios
    const testCases: {
      type: number;
      originId: string;
      expected: string | null;
    }[] = [
      {
        type: 0, // MINT
        originId:
          '0x742d35cc6dd9b0c2c3f8b8a8d8f8e8f8e8f8e8f8e8f8e8f8e8f8e8f8e8f8e8',
        expected: null, // Will be computed
      },
      {
        type: 1, // RELEASE
        originId:
          '0x123456789abcdef123456789abcdef123456789abcdef123456789abcdef12',
        expected: null,
      },
    ];

    // This test ensures consistency but doesn't verify against actual contract
    // For contract verification, use the testActionIdConsistency method
    testCases.forEach((testCase, index) => {
      const service = new RelayerService(
        null as any,
        null as any,
        null as any,
        null as any,
      );
      const result = service.debugComputeActionId(
        testCase.type,
        testCase.originId,
      );

      expect(result.computedActionId).toMatch(/^0x[a-f0-9]{64}$/);
      expect(result.type).toBe(testCase.type);
      expect(result.originId).toBe(testCase.originId);

      // Store for consistency check
      testCase.expected = result.computedActionId;
    });

    // Verify consistency on re-computation
    testCases.forEach((testCase) => {
      const service = new RelayerService(
        null as any,
        null as any,
        null as any,
        null as any,
      );
      const result = service.debugComputeActionId(
        testCase.type,
        testCase.originId,
      );
      expect(result.computedActionId).toBe(testCase.expected);
    });
  });
});
