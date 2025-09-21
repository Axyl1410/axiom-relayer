import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { CommonModule } from '../../common/common.module';
import { RelayerSwitchController } from './relayer-switch.controller';
import { RelayerService } from './relayer.service';
import { RelayerRefactoredService } from './relayer-refactored.service';

@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    RelayerService, // Keep for RelayerSwitchController backward compatibility
    RelayerRefactoredService, // New refactored version
  ],
  controllers: [
    RelayerSwitchController, // Switch controller for both versions
  ],
  exports: [RelayerRefactoredService], // Only export the refactored version
})
export class RelayerModule {}
