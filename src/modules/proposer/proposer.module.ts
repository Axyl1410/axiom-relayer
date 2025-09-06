import { Module } from '@nestjs/common';
import { ProposerService } from './proposer.service';

@Module({
  providers: [ProposerService],
  exports: [ProposerService],
})
export class ProposerModule {}
