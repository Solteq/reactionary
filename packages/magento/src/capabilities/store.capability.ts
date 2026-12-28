import type {
  Cache,
  NotFoundError,
  RequestContext,
  Result,
  StoreFactory,
  StoreFactoryOutput,
  StoreFactoryWithOutput,
  StorePaginatedResult,
  StoreQueryById,
  StoreQueryByProximity,
  StoreQueryForList,
} from '@reactionary/core';
import {
  Reactionary,
  StoreCapability,
  StorePaginatedResultSchema,
  StoreQueryByIdSchema,
  StoreQueryByProximitySchema,
  StoreQueryForListSchema,
  StoreSchema,
  error,
  success,
} from '@reactionary/core';
import createDebug from 'debug';
import * as z from 'zod';
import type { MagentoClient } from '../core/client.js';
import type { MagentoStoreFactory } from '../factories/store/store.factory.js';
import type { MagentoConfiguration } from '../schema/configuration.schema.js';
import { MagentoStoreSourceSchema, type MagentoStoreSource } from '../schema/magento.schema.js';
import type { MagentoSource, MagentoSourceList } from '../schema/magento.types.js';

const debug = createDebug('reactionary:magento:store');

const SOURCES_PAGE_SIZE = 500;
const EARTH_RADIUS_KM = 6371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Great-circle distance in kilometres. */
function haversineKm(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number,
): number {
  const dLat = toRadians(latitudeB - latitudeA);
  const dLon = toRadians(longitudeB - longitudeA);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(latitudeA)) *
      Math.cos(toRadians(latitudeB)) *
      Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

/**
 * Stores are Magento MSI inventory sources. MSI has no geo query, so every
 * source is read over the admin channel and the proximity filter
 * (radius in kilometres, like commercetools), nearest-first sort and limit
 * are applied in memory. Sources without coordinates are never returned.
 *
 * The usable sources are cached for an hour as one entry, shared by every
 * query. To read them again sooner, invalidate the dependency id
 * `magento_inventory_sources:{baseUrl}/rest/{storeCode}`.
 */
export class MagentoStoreCapability<
  TFactory extends StoreFactory = MagentoStoreFactory,
> extends StoreCapability<StoreFactoryOutput<TFactory>> {
  protected config: MagentoConfiguration;
  protected factory: StoreFactoryWithOutput<TFactory>;

  /** The source fields that are cached and given to the factory. */
  protected sourceSchema: typeof MagentoStoreSourceSchema = MagentoStoreSourceSchema;

  protected sourcesTimeToLiveInSeconds = 60 * 60;

  constructor(
    config: MagentoConfiguration,
    cache: Cache,
    context: RequestContext,
    public magentoApi: MagentoClient,
    factory: StoreFactoryWithOutput<TFactory>,
  ) {
    super(cache, context);
    this.config = config;
    this.factory = factory;
  }

  @Reactionary({
    inputSchema: StoreQueryByProximitySchema,
    outputSchema: z.array(StoreSchema),
  })
  public override async queryByProximity(
    payload: StoreQueryByProximity,
  ): Promise<Result<Array<StoreFactoryOutput<TFactory>>>> {
    const sources = await this.getStoreSources();

    const nearby: Array<{ source: MagentoStoreSource; distance: number }> = [];
    for (const source of sources) {
      const distance = haversineKm(
        payload.latitude,
        payload.longitude,
        source.latitude,
        source.longitude,
      );
      if (distance <= payload.distance) {
        nearby.push({ source, distance });
      }
    }

    nearby.sort((a, b) => a.distance - b.distance);
    debug('queryByProximity: %d of %d sources in range', nearby.length, sources.length);

    return success(
      nearby
        .slice(0, payload.limit)
        .map(({ source }) => this.factory.parseStore(this.context, source)),
    );
  }

  @Reactionary({
    inputSchema: StoreQueryForListSchema,
    outputSchema: StorePaginatedResultSchema,
  })
  public override async list(
    payload: StoreQueryForList,
  ): Promise<Result<StorePaginatedResult>> {
    const sources = await this.getStoreSources();
    const { pageNumber, pageSize } = payload.paginationOptions;
    const startIndex = (pageNumber - 1) * pageSize;

    return success({
      pageNumber,
      pageSize,
      totalCount: sources.length,
      totalPages: Math.ceil(sources.length / pageSize),
      items: sources
        .slice(startIndex, startIndex + pageSize)
        .map((source) => this.factory.parseStore(this.context, source)),
    });
  }

  @Reactionary({
    inputSchema: StoreQueryByIdSchema,
    outputSchema: StoreSchema,
  })
  public override async getById(
    payload: StoreQueryById,
  ): Promise<Result<StoreFactoryOutput<TFactory>, NotFoundError>> {
    const sources = await this.getStoreSources();
    const source = sources.find(
      (candidate) => candidate.source_code === payload.identifier.key,
    );

    if (!source) {
      return error<NotFoundError>({ type: 'NotFound', identifier: payload.identifier });
    }

    return success(this.factory.parseStore(this.context, source));
  }

  protected async getStoreSources(): Promise<MagentoStoreSource[]> {
    const cached = await this.readCachedSources();
    if (cached) {
      return cached;
    }

    const { sources, complete } = await this.fetchAllSources();
    const storeSources = sources
      .filter((source) => this.isUsableSource(source))
      .map((source) => this.sourceSchema.parse(source));

    if (complete) {
      await this.cacheSources(storeSources);
    }
    return storeSources;
  }

  protected isUsableSource(source: MagentoSource): boolean {
    return !!source.enabled && source.latitude != null && source.longitude != null;
  }

  protected getSourcesCacheKey(): string {
    const fields = Object.keys(this.sourceSchema.shape).sort().join(',');
    return `${this.getSourcesDependencyId()}:${fields}`;
  }

  protected getSourcesDependencyId(): string {
    return `magento_inventory_sources:${this.config.baseUrl}/rest/${this.config.storeCode}`;
  }

  protected async readCachedSources(): Promise<MagentoStoreSource[] | null> {
    try {
      return await this.cache.get(this.getSourcesCacheKey(), z.array(this.sourceSchema));
    } catch (err) {
      debug('reading the cached sources failed: %O', err);
      return null;
    }
  }

  protected async cacheSources(sources: MagentoStoreSource[]): Promise<void> {
    try {
      await this.cache.put(this.getSourcesCacheKey(), sources, {
        ttlSeconds: this.sourcesTimeToLiveInSeconds,
        dependencyIds: [this.getSourcesDependencyId()],
      });
    } catch (err) {
      debug('caching the sources failed: %O', err);
    }
  }

  protected async fetchAllSources(): Promise<MagentoSourceList> {
    const sources = new Map<string, MagentoSource>();
    for (let page = 1; ; page++) {
      const params = new URLSearchParams();
      params.set('searchCriteria[pageSize]', String(SOURCES_PAGE_SIZE));
      params.set('searchCriteria[currentPage]', String(page));
      const response = await this.magentoApi.searchInventorySources(params);

      const sizeBefore = sources.size;
      for (const source of response.items ?? []) {
        sources.set(source.source_code, source);
      }

      const complete =
        response.total_count !== undefined && sources.size >= response.total_count;
      if (complete || sources.size === sizeBefore) {
        return { sources: [...sources.values()], complete };
      }
    }
  }
}
