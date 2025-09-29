import { Test, TestingModule } from '@nestjs/testing';
import { AlertingService, AlertSeverity, AlertType } from './alerting.service';

describe('AlertingService', () => {
  let service: AlertingService;

  beforeAll(async () => {
    process.env.ALERTING_ENABLED = 'true';
    const module: TestingModule = await Test.createTestingModule({
      providers: [AlertingService],
    }).compile();
    service = module.get(AlertingService);
  });

  it('sendAlert respects cooldown and returns boolean', async () => {
    const ok1 = await service.sendAlert({
      type: AlertType.DATABASE_ERROR,
      severity: AlertSeverity.HIGH,
      title: 'Test',
      message: 'Message',
      metadata: {},
    });
    const ok2 = await service.sendAlert({
      type: AlertType.DATABASE_ERROR,
      severity: AlertSeverity.HIGH,
      title: 'Test2',
      message: 'Message2',
      metadata: {},
    });
    expect(typeof ok1).toBe('boolean');
    expect(ok2).toBe(false); // second should be cooled down
  });

  it('getAlertingStatus returns shape', () => {
    const status = service.getAlertingStatus();
    expect(status).toHaveProperty('enabled');
    expect(status).toHaveProperty('cooldownMs');
    expect(status).toHaveProperty('activeAlerts');
  });
});
