import { Test, TestingModule } from '@nestjs/testing';
import {
  ErrorCode,
  StructuredLoggerService,
} from './structured-logger.service';

describe('StructuredLoggerService', () => {
  let service: StructuredLoggerService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StructuredLoggerService],
    }).compile();

    service = module.get(StructuredLoggerService);
  });

  it('inferErrorCode maps common reasons', () => {
    expect(service.inferErrorCode('origin not found')).toBe(
      ErrorCode.ORIGIN_NOT_FOUND,
    );
    expect(service.inferErrorCode('action not found')).toBe(
      ErrorCode.ACTION_NOT_FOUND,
    );
    expect(service.inferErrorCode('expected mismatch')).toBe(
      ErrorCode.EXPECTED_ACTION_ID_MISMATCH,
    );
    expect(service.inferErrorCode('database error')).toBe(
      ErrorCode.DATABASE_ERROR,
    );
    expect(service.inferErrorCode('rpc provider down')).toBe(
      ErrorCode.RPC_ERROR,
    );
    expect(service.inferErrorCode('timeout')).toBe(ErrorCode.TIMEOUT_ERROR);
    expect(service.inferErrorCode('connection unhealthy')).toBe(
      ErrorCode.CONNECTION_UNHEALTHY,
    );
  });
});
