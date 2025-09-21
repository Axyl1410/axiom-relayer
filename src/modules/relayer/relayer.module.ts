import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { CommonModule } from '../../common/common.module';
import { RelayerController } from './relayer.controller';
import { RelayerRefactoredService } from './relayer-refactored.service';

@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    RelayerRefactoredService, // Refactored version only
  ],
  controllers: [
    RelayerController,
  ],
  exports: [RelayerRefactoredService],
})
export class RelayerModule {}
