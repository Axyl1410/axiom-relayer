import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../database/prisma/prisma.service';
import { ProposerService } from './proposer.service';

describe('ProposerService', () => {
  let service: ProposerService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProposerService,
        {
          provide: PrismaService,
          useValue: {
            bridgeDeployment: { count: jest.fn().mockResolvedValue(0) },
          },
        },
      ],
    }).compile();

    service = module.get(ProposerService);
  });

  afterAll(async () => {
    await service.onModuleDestroy();
  });

  it('getStatus returns expected shape', () => {
    const status = service.getStatus();
    expect(status.status).toBe('active');
    expect(typeof status.timestamp).toBe('string');
    expect(typeof status.providers).toBe('number');
  });

  it('getProvider returns cached provider per key', async () => {
    const rpcUrl = 'http://localhost:8545';
    const chainId = 5001;
    const p1 = await service.getProvider(rpcUrl, chainId);
    const p2 = await service.getProvider(rpcUrl, chainId);
    expect(p2).toBe(p1);
  });

  it('checkConnectivity handles failure and returns boolean', async () => {
    const ok = await service.checkConnectivity('http://localhost:8545', 5001);
    expect(typeof ok).toBe('boolean');
  });

  it('getLatestBlock returns number or null', async () => {
    const result = await service.getLatestBlock('http://localhost:8545', 5001);
    expect(['number', 'object']).toContain(typeof result);
  });
});
