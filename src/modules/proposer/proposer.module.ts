import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { CommonModule } from '../../common/common.module';
import { ProposerService } from './proposer.service';
import { ProposerRefactoredService } from './proposer-refactored.service';
import { ProposerController } from './proposer.controller';

@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    ProposerService, // Keep original for backward compatibility
    ProposerRefactoredService, // New refactored version
  ],
  controllers: [ProposerController],
  exports: [ProposerService, ProposerRefactoredService],
})
export class ProposerModule {}
