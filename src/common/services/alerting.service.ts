/* eslint-disable */

import { Injectable, Logger } from '@nestjs/common';

export interface AlertConfig {
  enabled: boolean;
  webhookUrl?: string;
  emailRecipients?: string[];
  slackChannel?: string;
  discordWebhook?: string;
  cooldownMs: number; // Minimum time between same type alerts
}

export interface Alert {
  id: string;
  type: AlertType;
  severity: AlertSeverity;
  title: string;
  message: string;
  metadata: Record<string, any>;
  timestamp: Date;
}

export enum AlertType {
  CONNECTION_UNHEALTHY = 'CONNECTION_UNHEALTHY',
  LINK_RETRY_EXHAUSTED = 'LINK_RETRY_EXHAUSTED',
  QUEUE_OVERLOAD = 'QUEUE_OVERLOAD',
  DATABASE_ERROR = 'DATABASE_ERROR',
  RPC_ERROR = 'RPC_ERROR',
  HIGH_UNLINKED_ACTIONS = 'HIGH_UNLINKED_ACTIONS',
  PROCESSING_TIMEOUT = 'PROCESSING_TIMEOUT',
}

export enum AlertSeverity {
  LOW = 'low',
  MEDIUM = 'medium',
  HIGH = 'high',
  CRITICAL = 'critical',
}

@Injectable()
export class AlertingService {
  private readonly logger = new Logger(AlertingService.name);
  private lastAlerts = new Map<string, Date>();

  private config: AlertConfig = {
    enabled: process.env.ALERTING_ENABLED === 'true',
    webhookUrl: process.env.ALERTING_WEBHOOK_URL,
    emailRecipients: process.env.ALERTING_EMAIL_RECIPIENTS?.split(','),
    slackChannel: process.env.ALERTING_SLACK_CHANNEL,
    discordWebhook: process.env.ALERTING_DISCORD_WEBHOOK,
    cooldownMs: Number(process.env.ALERTING_COOLDOWN_MS || 300000), // 5 minutes default
  };

  async sendAlert(alert: Omit<Alert, 'id' | 'timestamp'>): Promise<boolean> {
    if (!this.config.enabled) {
      this.logger.debug('Alerting disabled, skipping alert:', alert.title);
      return false;
    }

    // Check cooldown
    const cooldownKey = `${alert.type}_${alert.severity}`;
    const lastAlert = this.lastAlerts.get(cooldownKey);
    const now = new Date();

    if (
      lastAlert &&
      now.getTime() - lastAlert.getTime() < this.config.cooldownMs
    ) {
      this.logger.debug(`Alert ${cooldownKey} is in cooldown, skipping`);
      return false;
    }

    const fullAlert: Alert = {
      id: this.generateAlertId(),
      timestamp: now,
      ...alert,
    };

    this.lastAlerts.set(cooldownKey, now);

    try {
      const sent = await this.deliverAlert(fullAlert);
      if (sent) {
        this.logger.log(
          `Alert sent: ${fullAlert.title} (${fullAlert.severity})`,
        );
      }
      return sent;
    } catch (error) {
      this.logger.error('Failed to send alert:', error);
      return false;
    }
  }

  // Specific alert methods for common scenarios
  async alertConnectionUnhealthy(
    connectionKey: string,
    consecutiveFailures: number,
    lastSuccessfulCall: Date,
  ) {
    return this.sendAlert({
      type: AlertType.CONNECTION_UNHEALTHY,
      severity:
        consecutiveFailures > 10 ? AlertSeverity.CRITICAL : AlertSeverity.HIGH,
      title: `Connection Unhealthy: ${connectionKey}`,
      message: `Connection ${connectionKey} has failed ${consecutiveFailures} consecutive times. Last successful call: ${lastSuccessfulCall.toISOString()}`,
      metadata: {
        connectionKey,
        consecutiveFailures,
        lastSuccessfulCall: lastSuccessfulCall.toISOString(),
        timeSinceLastSuccess: Date.now() - lastSuccessfulCall.getTime(),
      },
    });
  }

  async alertLinkRetryExhausted(
    type: 'origin' | 'action',
    actionId: string,
    originId: string | undefined,
    attempts: number,
  ) {
    return this.sendAlert({
      type: AlertType.LINK_RETRY_EXHAUSTED,
      severity: AlertSeverity.HIGH,
      title: `Link Retry Exhausted: ${type}`,
      message: `Failed to link ${type} after ${attempts} attempts. ActionId: ${actionId}${originId ? `, OriginId: ${originId}` : ''}`,
      metadata: {
        linkType: type,
        actionId,
        originId,
        attempts,
      },
    });
  }

  async alertQueueOverload(queueSize: number, threshold: number) {
    return this.sendAlert({
      type: AlertType.QUEUE_OVERLOAD,
      severity:
        queueSize > threshold * 2 ? AlertSeverity.CRITICAL : AlertSeverity.HIGH,
      title: 'Event Queue Overloaded',
      message: `Event queue has ${queueSize} items, exceeding threshold of ${threshold}`,
      metadata: {
        queueSize,
        threshold,
        overloadRatio: queueSize / threshold,
      },
    });
  }

  async alertHighUnlinkedActions(
    unlinkedCount: number,
    totalCount: number,
    threshold: number,
  ) {
    const percentage = (unlinkedCount / totalCount) * 100;
    return this.sendAlert({
      type: AlertType.HIGH_UNLINKED_ACTIONS,
      severity:
        percentage > threshold * 2
          ? AlertSeverity.CRITICAL
          : AlertSeverity.HIGH,
      title: 'High Unlinked Actions',
      message: `${unlinkedCount} out of ${totalCount} actions are unlinked (${percentage.toFixed(1)}%), exceeding threshold of ${threshold}%`,
      metadata: {
        unlinkedCount,
        totalCount,
        percentage,
        threshold,
      },
    });
  }

  async alertDatabaseError(error: string, operation: string) {
    return this.sendAlert({
      type: AlertType.DATABASE_ERROR,
      severity: AlertSeverity.HIGH,
      title: 'Database Error',
      message: `Database operation '${operation}' failed: ${error}`,
      metadata: {
        operation,
        error,
      },
    });
  }

  async alertRpcError(connectionKey: string, error: string, operation: string) {
    return this.sendAlert({
      type: AlertType.RPC_ERROR,
      severity: AlertSeverity.MEDIUM,
      title: `RPC Error: ${connectionKey}`,
      message: `RPC operation '${operation}' failed on ${connectionKey}: ${error}`,
      metadata: {
        connectionKey,
        operation,
        error,
      },
    });
  }

  private async deliverAlert(alert: Alert): Promise<boolean> {
    const promises: Promise<boolean>[] = [];

    // Webhook delivery
    if (this.config.webhookUrl) {
      promises.push(this.sendWebhook(alert));
    }

    // Discord webhook
    if (this.config.discordWebhook) {
      promises.push(this.sendDiscordWebhook(alert));
    }

    // Slack (if configured)
    if (this.config.slackChannel) {
      promises.push(this.sendSlackMessage(alert));
    }

    // Email (if configured)
    if (this.config.emailRecipients?.length) {
      promises.push(this.sendEmail(alert));
    }

    if (promises.length === 0) {
      this.logger.warn('No alert delivery methods configured');
      return false;
    }

    const results = await Promise.allSettled(promises);
    return results.some(
      (result) => result.status === 'fulfilled' && result.value === true,
    );
  }

  private async sendWebhook(alert: Alert): Promise<boolean> {
    try {
      const response = await fetch(this.config.webhookUrl!, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          alert: alert,
          service: 'oracle-relayer',
          timestamp: alert.timestamp.toISOString(),
        }),
      });
      return response.ok;
    } catch (error) {
      this.logger.error('Webhook delivery failed:', error);
      return false;
    }
  }

  private async sendDiscordWebhook(alert: Alert): Promise<boolean> {
    try {
      const color = this.getSeverityColor(alert.severity);
      const response = await fetch(this.config.discordWebhook!, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          embeds: [
            {
              title: `🚨 ${alert.title}`,
              description: alert.message,
              color: color,
              fields: Object.entries(alert.metadata).map(([key, value]) => ({
                name: key,
                value: String(value),
                inline: true,
              })),
              timestamp: alert.timestamp.toISOString(),
              footer: {
                text: `Oracle Relayer | ${alert.type} | ${alert.severity.toUpperCase()}`,
              },
            },
          ],
        }),
      });
      return response.ok;
    } catch (error) {
      this.logger.error('Discord webhook delivery failed:', error);
      return false;
    }
  }

  private async sendSlackMessage(alert: Alert): Promise<boolean> {
    // Placeholder for Slack integration
    // Would require Slack Web API setup
    this.logger.debug('Slack integration not implemented yet');
    return false;
  }

  private async sendEmail(alert: Alert): Promise<boolean> {
    // Placeholder for email integration
    // Would require email service setup (SendGrid, SES, etc.)
    this.logger.debug('Email integration not implemented yet');
    return false;
  }

  private getSeverityColor(severity: AlertSeverity): number {
    switch (severity) {
      case AlertSeverity.LOW:
        return 0x00ff00; // Green
      case AlertSeverity.MEDIUM:
        return 0xffff00; // Yellow
      case AlertSeverity.HIGH:
        return 0xff8000; // Orange
      case AlertSeverity.CRITICAL:
        return 0xff0000; // Red
      default:
        return 0x808080; // Gray
    }
  }

  private generateAlertId(): string {
    return `alert_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  // Health check method
  getAlertingStatus() {
    return {
      enabled: this.config.enabled,
      configured: {
        webhook: !!this.config.webhookUrl,
        discord: !!this.config.discordWebhook,
        slack: !!this.config.slackChannel,
        email: !!this.config.emailRecipients?.length,
      },
      cooldownMs: this.config.cooldownMs,
      activeAlerts: this.lastAlerts.size,
      lastAlerts: Array.from(this.lastAlerts.entries()).map(
        ([type, timestamp]) => ({
          type,
          timestamp: timestamp.toISOString(),
        }),
      ),
    };
  }
}
