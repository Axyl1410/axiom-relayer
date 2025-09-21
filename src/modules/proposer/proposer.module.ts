import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { CommonModule } from '../../common/common.module';
import { ProposerRefactoredService } from './proposer-refactored.service';
import { ProposerController } from './proposer.controller';

@Module({
  imports: [CommonModule],
  providers: [
    PrismaService,
    ProposerRefactoredService, // New refactored version
  ],
  controllers: [ProposerController],
  exports: [ProposerRefactoredService],
})
export class ProposerModule {}
