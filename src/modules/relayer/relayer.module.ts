import { Module } from '@nestjs/common';
import { AlertingService } from '../../common/services/alerting.service';
import { EventQueueService } from '../../common/services/event-queue.service';
import { StructuredLoggerService } from '../../common/services/structured-logger.service';
import { PrismaService } from '../../database/prisma/prisma.service';
import { RelayerController } from './relayer.controller';
import { RelayerService } from './relayer.service';

@Module({
  providers: [
    PrismaService,
    EventQueueService,
    StructuredLoggerService,
    AlertingService,
    RelayerService,
  ],
  controllers: [RelayerController],
  exports: [
    RelayerService,
    EventQueueService,
    StructuredLoggerService,
    AlertingService,
  ],
})
export class RelayerModule {}
