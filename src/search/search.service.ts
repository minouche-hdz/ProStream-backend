import { Injectable } from '@nestjs/common';
import { TmdbService } from '../tmdb/tmdb.service';
import { ProwlarrService } from '../prowlarr/prowlarr.service';

@Injectable()
export class SearchService {
  constructor(
    private readonly tmdbService: TmdbService,
    private readonly prowlarrService: ProwlarrService,
  ) {}

  async unifiedSearch(query: string) {
    // Lancer les deux recherches en parallèle
    const [tmdbResults, prowlarrResults] = await Promise.all([
      this.tmdbService.searchMovies(query),
      this.prowlarrService.search(query),
    ]);

    return {
      movies: tmdbResults.results,
      torrents: prowlarrResults.results,
    };
  }
}
