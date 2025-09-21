import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { CommonModule } from '../../common/common.module';
import { RelayerController } from './relayer.controller';
import { RelayerSwitchController } from './relayer-switch.controller';
import { RelayerService } from './relayer.service';
import { RelayerRefactoredService } from './relayer-refactored.service';

@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    RelayerService, // Keep original for backward compatibility
    RelayerRefactoredService, // New refactored version
  ],
  controllers: [
    RelayerController, // Original controller (legacy)
    RelayerSwitchController, // Switch controller for both versions
  ],
  exports: [RelayerService, RelayerRefactoredService],
})
export class RelayerModule {}
