import { Controller, Get, Post, Body, Param, Query } from '@nestjs/common';
import { ProposerRefactoredService, ProposalRequest } from './proposer-refactored.service';

@Controller('proposer')
export class ProposerController {
  constructor(private readonly proposer: ProposerRefactoredService) {}

  @Get('status')
  getStatus() {
    return this.proposer.getStatus();
  }

  @Get('health')
  getHealth() {
    return this.proposer.getHealth();
  }

  @Get('configs')
  getBridgeConfigs() {
    return {
      bridges: this.proposer.getBridgeConfigs(),
    };
  }

  @Get('connectivity/:address/:chainId')
  async checkConnectivity(
    @Param('address') address: string,
    @Param('chainId') chainId: string
  ) {
    const isConnected = await this.proposer.checkConnectivity(
      address,
      Number(chainId)
    );
    
    return {
      address,
      chainId: Number(chainId),
      connected: isConnected,
    };
  }

  @Get('latest-block/:address/:chainId')
  async getLatestBlock(
    @Param('address') address: string,
    @Param('chainId') chainId: string
  ) {
    const latestBlock = await this.proposer.getLatestBlock(
      address,
      Number(chainId)
    );
    
    return {
      address,
      chainId: Number(chainId),
      latestBlock,
    };
  }

  @Post('propose')
  async proposeAction(@Body() request: ProposalRequest) {
    return this.proposer.proposeAction(request);
  }

  @Post('propose/mint')
  async proposeMint(@Body() request: {
    bridgeAddress: string;
    chainId: number;
    depositId: string;
    token: string;
    to: string;
    amount: string;
    sourceChainId: number;
    targetChainId: number;
  }) {
    const proposalRequest: ProposalRequest = {
      ...request,
      actionType: 'mint',
      originId: request.depositId,
    };
    
    return this.proposer.proposeAction(proposalRequest);
  }

  @Post('propose/release')
  async proposeRelease(@Body() request: {
    bridgeAddress: string;
    chainId: number;
    burnId: string;
    token: string;
    to: string;
    amount: string;
    sourceChainId: number;
    targetChainId: number;
  }) {
    const proposalRequest: ProposalRequest = {
      ...request,
      actionType: 'release',
      originId: request.burnId,
    };
    
    return this.proposer.proposeAction(proposalRequest);
  }
}