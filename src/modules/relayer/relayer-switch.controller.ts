import { Controller, Get, Param, Query } from '@nestjs/common';
import { RelayerService } from './relayer.service';
import { RelayerRefactoredService } from './relayer-refactored.service';

/**
 * Controller cho Relayer service với backward compatibility
 * Mặc định sử dụng refactored version, legacy version vẫn có thể truy cập qua ?version=legacy
 */
@Controller('relayer')
export class RelayerSwitchController {
  constructor(
    private readonly legacyRelayer: RelayerService,
    private readonly refactoredRelayer: RelayerRefactoredService
  ) {}

  private getRelayerService(version?: string) {
    return version === 'legacy' ? this.legacyRelayer : this.refactoredRelayer;
  }

  @Get('pending-actions')
  pending(@Query('limit') limit?: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.pendingActions(limit ? Number(limit) : 50);
  }

  @Get('pending-actions/paged')
  pendingPaged(
    @Query('skip') skip?: string,
    @Query('take') take?: string,
    @Query('version') version?: string
  ) {
    const relayer = this.getRelayerService(version);
    return relayer.pendingActionsPaged(
      skip ? Number(skip) : 0,
      take ? Number(take) : 50
    );
  }

  @Get('health')
  health(@Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.health();
  }

  @Get('actions/:id')
  action(@Param('id') id: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.getAction(id);
  }

  @Get('actions/:id/full')
  actionFull(@Param('id') id: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.getFullAction(id);
  }

  @Get('actions/:id/approvals')
  approvals(@Param('id') id: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.getApprovals(id);
  }

  @Get('deposits/:id')
  deposit(@Param('id') id: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.getDeposit(id);
  }

  @Get('burns/:id')
  burn(@Param('id') id: string, @Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.getBurn(id);
  }

  @Get('stats')
  stats(@Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.stats();
  }

  @Get('signers/latest')
  async latestSigners(@Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return await relayer
      .stats()
      .then((s: { currentSigners: string[]; threshold: number }) => ({
        signers: s.currentSigners,
        threshold: s.threshold,
      }));
  }

  @Get('token-mapping')
  async tokenMapping(
    @Query('bridge') bridge?: string,
    @Query('chainId') chainId?: string,
    @Query('wrapped') wrapped?: string,
    @Query('original') original?: string,
    @Query('version') version?: string
  ) {
    const relayer = this.getRelayerService(version);
    return relayer.resolveTokenMapping({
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
    @Query('version') version?: string
  ) {
    const relayer = this.getRelayerService(version);
    return relayer.debugComputeActionId(Number(type), originId);
  }

  @Get('test/action-id/:type/:originId')
  testActionId(
    @Param('type') type: string,
    @Param('originId') originId: string,
    @Query('version') version?: string
  ) {
    const relayer = this.getRelayerService(version);
    return relayer.testActionIdConsistency(Number(type), originId);
  }

  @Get('repair/links')
  repairLinks(@Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.repairActionLinks();
  }

  @Get('repair/regenerate-action-ids')
  regenerateActionIds(@Query('version') version?: string) {
    const relayer = this.getRelayerService(version);
    return relayer.regenerateExpectedActionIds();
  }

  @Get('version/info')
  versionInfo() {
    return {
      versions: {
        refactored: {
          name: 'Refactored RelayerService',
          description: 'Modular implementation with separated concerns',
          active: true,
          default: true,
        },
        legacy: {
          name: 'Legacy RelayerService',
          description: 'Original monolithic implementation (for backward compatibility)',
          active: true,
          default: false,
        },
      },
      usage: {
        default: 'Refactored version is used by default',
        legacy: 'Use ?version=legacy for backward compatibility',
        refactored: 'Use without version parameter (default) or ?version=refactored',
      },
      recommendation: 'Refactored version is now the default and recommended implementation',
    };
  }
}