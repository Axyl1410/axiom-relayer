import { Module } from '@nestjs/common';
import { PrismaService } from '../database/prisma/prisma.service';
import {
  ConnectionManagerService,
  EventStorageService,
  EventScannerService,
  EventProcessorService,
  ActionLinkerService,
  HealthMonitoringService,
} from './services';

@Module({
  providers: [
    PrismaService,
    ConnectionManagerService,
    EventStorageService,
    EventScannerService,
    EventProcessorService,
    ActionLinkerService,
    HealthMonitoringService,
  ],
  exports: [
    ConnectionManagerService,
    EventStorageService,
    EventScannerService,
    EventProcessorService,
    ActionLinkerService,
    HealthMonitoringService,
  ],
})
export class CommonModule {}