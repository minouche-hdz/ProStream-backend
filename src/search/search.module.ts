import { Module } from '@nestjs/common';
import { SearchService } from './search.service';
import { SearchController } from './search.controller';
import { TmdbModule } from '../tmdb/tmdb.module';
import { ProwlarrModule } from '../prowlarr/prowlarr.module';
import { CacheModule } from '@nestjs/cache-manager';

@Module({
  imports: [TmdbModule, ProwlarrModule, CacheModule.register()],
  providers: [SearchService],
  controllers: [SearchController],
})
export class SearchModule {}
