import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from './prisma.service';

describe('PrismaService', () => {
  let service: PrismaService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrismaService],
    }).compile();

    service = module.get(PrismaService);
  });

  it('onModuleInit connects (no throw)', async () => {
    // The real client will try to connect; we just ensure method is callable.
    // In CI without DB, this may throw; to keep unit fast, mock $connect if present.
    const spy = jest
      .spyOn(service, '$connect' as any)
      .mockResolvedValue(undefined as any);
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    spy.mockRestore();
  });
});
