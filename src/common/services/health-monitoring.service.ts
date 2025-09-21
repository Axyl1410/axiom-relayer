import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma/prisma.service';
import { ConnectionManagerService } from './connection-manager.service';
import { BridgeConfig, HealthStatus } from '../types/bridge.types';

@Injectable()
export class HealthMonitoringService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HealthMonitoringService.name);
  private healthCheckInterval?: NodeJS.Timeout;
  private heartbeatInterval?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectionManager: ConnectionManagerService
  ) {}

  async onModuleInit(): Promise<void> {
    // Start health check interval
    const healthCheckMs = Number(process.env.HEALTH_CHECK_INTERVAL_MS || 30000);
    this.healthCheckInterval = setInterval(
      () =>
        this.healthCheckTick().catch((err) =>
          this.logger.error('Health check failed', err)
        ),
      healthCheckMs
    ).unref();

    // Start heartbeat monitoring
    const heartbeatMs = Number(process.env.HEARTBEAT_INTERVAL_MS || 60000);
    this.heartbeatInterval = setInterval(
      () =>
        this.heartbeatTick().catch((err) =>
          this.logger.error('Heartbeat tick failed', err)
        ),
      heartbeatMs
    ).unref();

    this.logger.log('Health monitoring service initialized');
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Health monitoring service shutting down...');
    this.stopped = true;

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = undefined;
    }

    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }

    this.logger.log('Health monitoring service shutdown complete');
  }

  /**
   * Thực hiện health check định kỳ
   */
  private async healthCheckTick(): Promise<void> {
    if (this.stopped) return;

    try {
      // Check database connection
      await this.checkDatabaseHealth();
      
      // Check connection manager health
      await this.checkConnectionHealth();

      this.logger.debug('Health check completed successfully');
    } catch (e) {
      this.logger.error('Health check failed:', e);
    }
  }

  /**
   * Thực hiện heartbeat monitoring
   */
  private async heartbeatTick(): Promise<void> {
    if (this.stopped) return;

    try {
      const connectionHealth = this.connectionManager.getConnectionHealth();
      
      for (const { key, health } of connectionHealth) {
        const idleTimeout = Number(process.env.IDLE_TIMEOUT_MS || 300000); // 5 phút
        const timeSinceLastCall = Date.now() - health.lastSuccessfulCall;

        if (timeSinceLastCall > idleTimeout && health.isHealthy) {
          this.logger.warn(
            `Connection idle for ${key}, time since last call: ${Math.round(timeSinceLastCall / 1000)}s`
          );
        }

        if (!health.isHealthy) {
          this.logger.warn(
            `Connection unhealthy for ${key}: ${health.consecutiveFailures} consecutive failures`
          );
        }
      }
    } catch (e) {
      this.logger.error('Heartbeat monitoring failed:', e);
    }
  }

  /**
   * Kiểm tra database health
   */
  async checkDatabaseHealth(): Promise<HealthStatus> {
    try {
      const start = Date.now();
      const deploymentCount = await this.prisma.bridgeDeployment.count();
      const duration = Date.now() - start;

      if (duration > 5000) { // > 5s is considered slow
        return {
          status: 'degraded',
          message: `Database responding slowly (${duration}ms)`,
          timestamp: new Date(),
          details: { deploymentCount, duration },
        };
      }

      return {
        status: 'healthy',
        message: `Database healthy (${duration}ms)`,
        timestamp: new Date(),
        details: { deploymentCount, duration },
      };
    } catch (e) {
      return {
        status: 'unhealthy',
        message: `Database connection failed: ${(e as Error).message}`,
        timestamp: new Date(),
        details: { error: (e as Error).message },
      };
    }
  }

  /**
   * Kiểm tra connection health
   */
  async checkConnectionHealth(): Promise<HealthStatus> {
    const connectionHealth = this.connectionManager.getConnectionHealth();
    
    if (connectionHealth.length === 0) {
      return {
        status: 'degraded',
        message: 'No blockchain connections configured',
        timestamp: new Date(),
      };
    }

    const unhealthyConnections = connectionHealth.filter(({ health }) => !health.isHealthy);
    const totalConnections = connectionHealth.length;

    if (unhealthyConnections.length === 0) {
      return {
        status: 'healthy',
        message: `All ${totalConnections} blockchain connections healthy`,
        timestamp: new Date(),
        details: { totalConnections, unhealthyCount: 0 },
      };
    }

    if (unhealthyConnections.length === totalConnections) {
      return {
        status: 'unhealthy',
        message: `All ${totalConnections} blockchain connections unhealthy`,
        timestamp: new Date(),
        details: { 
          totalConnections, 
          unhealthyCount: unhealthyConnections.length,
          unhealthyKeys: unhealthyConnections.map(({ key }) => key),
        },
      };
    }

    return {
      status: 'degraded',
      message: `${unhealthyConnections.length}/${totalConnections} blockchain connections unhealthy`,
      timestamp: new Date(),
      details: { 
        totalConnections, 
        unhealthyCount: unhealthyConnections.length,
        unhealthyKeys: unhealthyConnections.map(({ key }) => key),
      },
    };
  }

  /**
   * Lấy overall health status
   */
  async getOverallHealth(): Promise<HealthStatus> {
    try {
      const [dbHealth, connHealth] = await Promise.all([
        this.checkDatabaseHealth(),
        this.checkConnectionHealth(),
      ]);

      // Determine overall status based on component health
      let overallStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
      
      if (dbHealth.status === 'unhealthy' || connHealth.status === 'unhealthy') {
        overallStatus = 'unhealthy';
      } else if (dbHealth.status === 'degraded' || connHealth.status === 'degraded') {
        overallStatus = 'degraded';
      }

      return {
        status: overallStatus,
        message: `System ${overallStatus}`,
        timestamp: new Date(),
        details: {
          database: dbHealth,
          connections: connHealth,
        },
      };
    } catch (e) {
      return {
        status: 'unhealthy',
        message: `Health check failed: ${(e as Error).message}`,
        timestamp: new Date(),
        details: { error: (e as Error).message },
      };
    }
  }

  /**
   * Lấy detailed health information
   */
  async getDetailedHealth(): Promise<{
    overall: HealthStatus;
    database: HealthStatus;
    connections: HealthStatus;
    connectionDetails: Array<{ key: string; health: any; timeSinceLastCall: number }>;
  }> {
    const [overall, database, connections] = await Promise.all([
      this.getOverallHealth(),
      this.checkDatabaseHealth(),
      this.checkConnectionHealth(),
    ]);

    const connectionDetails = this.connectionManager.getConnectionHealth().map(({ key, health }) => ({
      key,
      health: {
        isHealthy: health.isHealthy,
        consecutiveFailures: health.consecutiveFailures,
        lastSuccessfulCall: new Date(health.lastSuccessfulCall).toISOString(),
      },
      timeSinceLastCall: Date.now() - health.lastSuccessfulCall,
    }));

    return {
      overall,
      database,
      connections,
      connectionDetails,
    };
  }

  /**
   * Check if system is ready to process requests
   */
  async isReady(): Promise<boolean> {
    try {
      const health = await this.getOverallHealth();
      return health.status !== 'unhealthy';
    } catch {
      return false;
    }
  }

  /**
   * Check if system is alive (basic liveness check)
   */
  isAlive(): boolean {
    return !this.stopped;
  }
}