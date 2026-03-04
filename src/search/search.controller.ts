import { Controller, Get, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { SearchService } from './search.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard/jwt-auth.guard';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { CacheInterceptor } from '@nestjs/cache-manager';

@ApiTags('search')
@Controller('search')
@UseGuards(JwtAuthGuard)
@UseInterceptors(CacheInterceptor)
@ApiBearerAuth()
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @ApiOperation({ summary: 'Recherche unifiée (TMDB + Prowlarr)' })
  @ApiQuery({ name: 'query', type: String })
  async search(@Query('query') query: string) {
    return this.searchService.unifiedSearch(query);
  }
}
