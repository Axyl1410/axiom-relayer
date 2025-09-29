import { Test, TestingModule } from '@nestjs/testing';
import { ValidatorService } from './validator.service';

describe('ValidatorService', () => {
  let service: ValidatorService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ValidatorService],
    }).compile();

    service = module.get(ValidatorService);
  });

  it('getStatus returns active', () => {
    expect(service.getStatus()).toEqual({
      status: 'active',
      message: 'Validator is running',
    });
  });
});
