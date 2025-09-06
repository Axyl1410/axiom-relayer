import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthController } from './modules/health/health.controller';
import { ProposerModule } from './modules/proposer/proposer.module';
import { RelayerModule } from './modules/relayer/relayer.module';
import { ValidatorModule } from './modules/validator/validator.module';

@Module({
  imports: [RelayerModule, ValidatorModule, ProposerModule],
  controllers: [AppController, HealthController],
  providers: [AppService],
})
export class AppModule {}
