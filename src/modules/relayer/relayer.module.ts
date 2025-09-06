import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { RelayerController } from './relayer.controller';
import { RelayerService } from './relayer.service';

@Module({
  providers: [PrismaService, RelayerService],
  controllers: [RelayerController],
  exports: [],
})
export class RelayerModule {}
