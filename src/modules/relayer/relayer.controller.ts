import { Controller, Get, Param, Query } from '@nestjs/common';
import { AlertingService } from '../../common/services/alerting.service';
import { EventQueueService } from '../../common/services/event-queue.service';
import { RelayerService } from './relayer.service';

@Controller('relayer')
export class RelayerController {
  constructor(
    private readonly relayer: RelayerService,
    private readonly eventQueue: EventQueueService,
    private readonly alerting: AlertingService,
  ) {}

  @Get('pending-actions')
  pending(@Query('limit') limit?: string) {
    return this.relayer.pendingActions(limit ? Number(limit) : 50);
  }

  @Get('pending-actions/paged')
  pendingPaged(@Query('skip') skip?: string, @Query('take') take?: string) {
    return this.relayer.pendingActionsPaged(
      skip ? Number(skip) : 0,
      take ? Number(take) : 50,
    );
  }

  @Get('health')
  health() {
    return this.relayer.health();
  }

  @Get('actions/:id')
  action(@Param('id') id: string) {
    return this.relayer.getAction(id);
  }

  @Get('actions/:id/full')
  actionFull(@Param('id') id: string) {
    return this.relayer.getFullAction(id);
  }

  @Get('actions/:id/approvals')
  approvals(@Param('id') id: string) {
    return this.relayer.getApprovals(id);
  }

  @Get('deposits/:id')
  deposit(@Param('id') id: string) {
    return this.relayer.getDeposit(id);
  }

  @Get('burns/:id')
  burn(@Param('id') id: string) {
    return this.relayer.getBurn(id);
  }

  @Get('stats')
  stats() {
    return this.relayer.stats();
  }

  @Get('signers/latest')
  async latestSigners() {
    return await this.relayer
      .stats()
      .then((s: { currentSigners: string[]; threshold: number }) => ({
        signers: s.currentSigners,
        threshold: s.threshold,
      }));
  }

  // Resolve wrapped <-> original token mapping from persisted events
  // Usage:
  // - GET /relayer/token-mapping?wrapped=0x..&bridge=0x..&chainId=...
  // - GET /relayer/token-mapping?original=0x..&bridge=0x..&chainId=...
  @Get('token-mapping')
  async tokenMapping(
    @Query('bridge') bridge?: string,
    @Query('chainId') chainId?: string,
    @Query('wrapped') wrapped?: string,
    @Query('original') original?: string,
  ) {
    return this.relayer.resolveTokenMapping({
      bridgeAddress: bridge,
      chainId: chainId ? Number(chainId) : undefined,
      wrapped,
      original,
    });
  }

  @Get('debug/action-id/:type/:originId')
  debugActionId(
    @Param('type') type: string,
    @Param('originId') originId: string,
  ) {
    return this.relayer.debugComputeActionId(Number(type), originId);
  }

  @Get('test/action-id/:type/:originId')
  testActionId(
    @Param('type') type: string,
    @Param('originId') originId: string,
  ) {
    return this.relayer.testActionIdConsistency(Number(type), originId);
  }

  @Get('repair/links')
  repairLinks() {
    return this.relayer.repairActionLinks();
  }

  @Get('repair/regenerate-action-ids')
  regenerateActionIds() {
    return this.relayer.regenerateExpectedActionIds();
  }

  @Get('debug/unlinked-actions')
  getUnlinkedActions(@Query('limit') limit?: string) {
    return this.relayer.getUnlinkedActions(limit ? Number(limit) : 100);
  }

  @Get('debug/link-status')
  getLinkStatus() {
    return this.relayer.getLinkStatus();
  }

  @Get('debug/queue-status')
  getQueueStatus() {
    return this.eventQueue.getQueueStatus();
  }

  @Get('debug/queue-items')
  getQueueItems(@Query('limit') limit?: string) {
    return this.eventQueue.getQueueItems(limit ? Number(limit) : 50);
  }

  @Get('debug/alerting-status')
  getAlertingStatus() {
    return this.alerting.getAlertingStatus();
  }

  @Get('debug/database-io-stats')
  getDatabaseIoStats() {
    return this.relayer.getDatabaseIoStats();
  }

  @Get('debug/check-stuck-state')
  async checkStuckState() {
    return this.relayer.checkAndFixStuckState();
  }
}
