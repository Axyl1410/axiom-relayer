import { Injectable } from '@nestjs/common';

@Injectable()
export class ProposerService {
  getStatus() {
    return { status: 'active', message: 'Proposer is running' };
  }
}
