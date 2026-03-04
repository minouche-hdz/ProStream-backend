import { Module } from '@nestjs/common';
import { ProwlarrService } from './prowlarr.service';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { ProwlarrController } from './prowlarr.controller';
import { CacheModule } from '@nestjs/cache-manager';

@Module({
  imports: [HttpModule, ConfigModule, CacheModule.register()],
  providers: [ProwlarrService],
  exports: [ProwlarrService],
  controllers: [ProwlarrController],
})
export class ProwlarrModule {}
