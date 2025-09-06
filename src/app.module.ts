import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { RelayerModule } from './relayer/relayer.module';

@Module({
  imports: [RelayerModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
