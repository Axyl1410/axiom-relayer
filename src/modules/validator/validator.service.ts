import { Injectable } from '@nestjs/common';

@Injectable()
export class ValidatorService {
  getStatus() {
    return { status: 'active', message: 'Validator is running' };
  }
}
