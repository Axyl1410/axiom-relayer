import { Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { ProposerService } from './proposer.service';

@Module({
  providers: [PrismaService, ProposerService],
  exports: [ProposerService],
})
export class ProposerModule {}
