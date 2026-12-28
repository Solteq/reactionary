import type { RequestContext } from '@reactionary/core';
import { MemoryCache, NoOpCache, StoreSchema, createInitialRequestContext } from '@reactionary/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { MagentoStoreCapability } from '../capabilities/store.capability.js';
import { MagentoClient } from '../core/client.js';
import { withMagentoCapabilities } from '../core/initialize.js';
import { MagentoStoreFactory, type MagentoSource } from '../factories/store/store.factory.js';
import type { MagentoConfiguration } from '../schema/configuration.schema.js';
import { MagentoStoreSourceSchema, type MagentoStoreSource } from '../schema/magento.schema.js';

const config: MagentoConfiguration = {
  adminApiKey: 'token',
  baseUrl: 'https://example.com',
  mediaSource: 'DEFAULT',
  defaultCurrency: 'EUR',
  rootCategoryId: '2',
  allCurrencies: ['EUR'],
  storeCode: 'default',
  authStoreCode: 'default',
};

// Helsinki city centre — the query origin in every test.
const ORIGIN = { latitude: 60.1699, longitude: 24.9384 };

const HELSINKI: MagentoSource = {
  source_code: 'helsinki',
  name: 'Helsinki',
  enabled: true,
  latitude: 60.1699,
  longitude: 24.9384,
};
const ESPOO: MagentoSource = {
  source_code: 'espoo',
  name: 'Espoo',
  enabled: true,
  latitude: 60.2055,
  longitude: 24.6559,
}; // ~16 km
const TURKU: MagentoSource = {
  source_code: 'turku',
  name: 'Turku',
  enabled: true,
  latitude: 60.4518,
  longitude: 22.2666,
}; // ~150 km
const NO_COORDINATES: MagentoSource = {
  source_code: 'default',
  name: 'Default Source',
  enabled: true,
  latitude: null,
  longitude: null,
};
const DISABLED: MagentoSource = {
  source_code: 'closed',
  name: 'Closed',
  enabled: false,
  latitude: 60.1699,
  longitude: 24.9384,
};

describe('MagentoStoreCapability', () => {
  let reqCtx: RequestContext;
  let magentoApi: { searchInventorySources: ReturnType<typeof vi.fn> };
  let capability: MagentoStoreCapability;

  beforeEach(() => {
    reqCtx = createInitialRequestContext();
    magentoApi = { searchInventorySources: vi.fn() };
    capability = new MagentoStoreCapability(
      config,
      new NoOpCache(),
      reqCtx,
      magentoApi as unknown as MagentoClient,
      new MagentoStoreFactory(StoreSchema),
    );
  });

  const keys = async (distance: number, limit: number) => {
    const result = await capability.queryByProximity({ ...ORIGIN, distance, limit });
    expect(result.success).toBe(true);
    return result.success ? result.value.map((s) => s.identifier.key) : [];
  };

  it('sorts the stores nearest first', async () => {
    magentoApi.searchInventorySources.mockResolvedValue({
      items: [TURKU, HELSINKI, ESPOO],
      total_count: 3,
    });

    expect(await keys(500, 10)).toEqual(['helsinki', 'espoo', 'turku']);
  });

  it('excludes stores outside the radius (kilometres)', async () => {
    magentoApi.searchInventorySources.mockResolvedValue({
      items: [TURKU, HELSINKI, ESPOO],
      total_count: 3,
    });

    expect(await keys(50, 10)).toEqual(['helsinki', 'espoo']);
  });

  it('returns at most `limit` stores', async () => {
    magentoApi.searchInventorySources.mockResolvedValue({
      items: [TURKU, HELSINKI, ESPOO],
      total_count: 3,
    });

    expect(await keys(500, 2)).toEqual(['helsinki', 'espoo']);
  });

  it('excludes sources without coordinates', async () => {
    magentoApi.searchInventorySources.mockResolvedValue({
      items: [NO_COORDINATES, HELSINKI],
      total_count: 2,
    });

    expect(await keys(20000, 10)).toEqual(['helsinki']);
  });

  it('excludes disabled sources', async () => {
    magentoApi.searchInventorySources.mockResolvedValue({
      items: [DISABLED, ESPOO],
      total_count: 2,
    });

    expect(await keys(500, 10)).toEqual(['espoo']);
  });

  it('pages through every inventory source', async () => {
    magentoApi.searchInventorySources
      .mockResolvedValueOnce({ items: [TURKU], total_count: 2 })
      .mockResolvedValueOnce({ items: [HELSINKI], total_count: 2 });

    expect(await keys(500, 10)).toEqual(['helsinki', 'turku']);

    expect(magentoApi.searchInventorySources).toHaveBeenCalledTimes(2);
    const pages = magentoApi.searchInventorySources.mock.calls.map((call) =>
      (call[0] as URLSearchParams).get('searchCriteria[currentPage]'),
    );
    expect(pages).toEqual(['1', '2']);
  });
});

describe('MagentoStoreCapability source cache', () => {
  const EVERYWHERE = { ...ORIGIN, distance: 20000, limit: 10 };
  const IN_TURKU = { latitude: 60.4518, longitude: 22.2666, distance: 50, limit: 10 };
  const DEPENDENCY_ID = 'magento_inventory_sources:https://example.com/rest/default';

  let cache: MemoryCache;
  let searchInventorySources: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cache = new MemoryCache();
    searchInventorySources = vi.fn().mockResolvedValue({
      items: [TURKU, HELSINKI, ESPOO],
      total_count: 3,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createCapability(overrides: Partial<MagentoConfiguration> = {}) {
    return new MagentoStoreCapability(
      { ...config, ...overrides },
      cache,
      createInitialRequestContext(),
      { searchInventorySources } as unknown as MagentoClient,
      new MagentoStoreFactory(StoreSchema),
    );
  }

  async function keys(
    capability: MagentoStoreCapability,
    query: typeof EVERYWHERE = EVERYWHERE,
  ): Promise<string[]> {
    const result = await capability.queryByProximity(query);
    if (!result.success) {
      throw new Error(JSON.stringify(result.error));
    }
    return result.value.map((store) => store.identifier.key);
  }

  it('answers a query from other coordinates without a request to Magento', async () => {
    expect(await keys(createCapability())).toEqual(['helsinki', 'espoo', 'turku']);
    expect(await keys(createCapability(), IN_TURKU)).toEqual(['turku']);
    expect(await keys(createCapability(), { ...EVERYWHERE, limit: 1 })).toEqual(['helsinki']);

    expect(searchInventorySources).toHaveBeenCalledTimes(1);
  });

  it('keeps the entry for an hour', async () => {
    const put = vi.spyOn(cache, 'put');

    await keys(createCapability());

    expect(put).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(DEPENDENCY_ID), expect.any(Array), {
      ttlSeconds: 3600,
      dependencyIds: [DEPENDENCY_ID],
    });
  });

  it('reads the sources again after the entry is invalidated', async () => {
    await keys(createCapability());
    await cache.invalidate([DEPENDENCY_ID]);
    searchInventorySources.mockResolvedValue({ items: [ESPOO], total_count: 1 });

    expect(await keys(createCapability())).toEqual(['espoo']);
  });

  it.each([
    ['host', { baseUrl: 'https://other.example.com' }],
    ['store', { storeCode: 'other' }],
  ])('does not share an entry with a client of another Magento %s', async (_name, overrides) => {
    await keys(createCapability());
    searchInventorySources.mockResolvedValue({ items: [ESPOO], total_count: 1 });

    expect(await keys(createCapability(overrides))).toEqual(['espoo']);
    expect(await keys(createCapability())).toEqual(['helsinki', 'espoo', 'turku']);
  });

  it('caches nothing when a later page fails', async () => {
    const put = vi.spyOn(cache, 'put');
    searchInventorySources
      .mockResolvedValueOnce({ items: [TURKU], total_count: 2 })
      .mockRejectedValueOnce(new Error('503'));

    const result = await createCapability().queryByProximity(EVERYWHERE);

    expect(result.success).toBe(false);
    expect(put).not.toHaveBeenCalled();
    expect(await keys(createCapability())).toEqual(['helsinki', 'espoo', 'turku']);
  });

  it.each([
    ['an empty page before the total', [{ items: [TURKU], total_count: 2 }, { items: [], total_count: 2 }]],
    ['a repeated page before the total', [{ items: [TURKU], total_count: 2 }, { items: [TURKU], total_count: 2 }]],
    ['no total', [{ items: [TURKU] }, { items: [] }]],
  ])('answers with what it got but caches nothing on %s', async (_name, pages) => {
    const put = vi.spyOn(cache, 'put');
    for (const page of pages) {
      searchInventorySources.mockResolvedValueOnce(page);
    }

    expect(await keys(createCapability())).toEqual(['turku']);
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps contact details and unusable sources out of the cache', async () => {
    const put = vi.spyOn(cache, 'put');
    searchInventorySources.mockResolvedValue({
      items: [
        {
          ...HELSINKI,
          city: 'Helsinki',
          contact_name: 'Contact Person',
          email: 'contact@example.com',
          phone: '+358 10 123 4567',
          fax: '+358 10 123 4568',
        },
        DISABLED,
        NO_COORDINATES,
      ],
      total_count: 3,
    });

    await keys(createCapability());

    expect(put.mock.calls[0][1]).toEqual([{ ...HELSINKI, city: 'Helsinki' }]);
  });

  it('gives a factory subclass its extension attributes from a cached entry', async () => {
    const ExtendedStoreSchema = StoreSchema.safeExtend({ openHours: z.string() });
    class ExtendedStoreFactory extends MagentoStoreFactory<typeof ExtendedStoreSchema> {
      protected override parseSource(data: MagentoStoreSource) {
        return {
          ...super.parseSource(data),
          openHours: String(data.extension_attributes?.['open_hours']),
        };
      }
    }
    searchInventorySources.mockResolvedValue({
      items: [{ ...HELSINKI, extension_attributes: { open_hours: '9-17' } }],
      total_count: 1,
    });
    const query = () =>
      new MagentoStoreCapability<ExtendedStoreFactory>(
        config,
        cache,
        createInitialRequestContext(),
        { searchInventorySources } as unknown as MagentoClient,
        new ExtendedStoreFactory(ExtendedStoreSchema),
      ).queryByProximity(EVERYWHERE);

    const fromMagento = await query();
    const fromCache = await query();

    expect(searchInventorySources).toHaveBeenCalledTimes(1);
    expect(fromCache).toMatchObject({ success: true, value: [{ openHours: '9-17' }] });
    expect(fromCache).toEqual(fromMagento);
  });

  it('gives a capability subclass with more source fields its own entry', async () => {
    class PhoneStoreCapability extends MagentoStoreCapability {
      protected override sourceSchema = MagentoStoreSourceSchema.extend({
        phone: z.string().nullish(),
      });
    }
    const put = vi.spyOn(cache, 'put');
    searchInventorySources.mockResolvedValue({
      items: [{ ...HELSINKI, phone: '+358 10 123 4567', email: 'contact@example.com' }],
      total_count: 1,
    });

    await keys(createCapability());
    await new PhoneStoreCapability(
      config,
      cache,
      createInitialRequestContext(),
      { searchInventorySources } as unknown as MagentoClient,
      new MagentoStoreFactory(StoreSchema),
    ).queryByProximity(EVERYWHERE);

    expect(put.mock.calls.map((call) => call[1])).toEqual([
      [HELSINKI],
      [{ ...HELSINKI, phone: '+358 10 123 4567' }],
    ]);
    await cache.invalidate([DEPENDENCY_ID]);
    await keys(createCapability());
    expect(searchInventorySources).toHaveBeenCalledTimes(3);
  });

  it('accepts the empty list PHP sends for empty extension attributes', async () => {
    searchInventorySources.mockResolvedValue({
      items: [{ ...HELSINKI, extension_attributes: [] }],
      total_count: 1,
    });

    expect(await keys(createCapability())).toEqual(['helsinki']);
  });

  it('lists the stores in pages from the same entry', async () => {
    searchInventorySources.mockResolvedValue({
      items: [TURKU, DISABLED, HELSINKI, NO_COORDINATES, ESPOO],
      total_count: 5,
    });
    await keys(createCapability());

    const result = await createCapability().list({
      paginationOptions: { pageNumber: 2, pageSize: 2 },
    });

    expect(result).toMatchObject({
      success: true,
      value: { pageNumber: 2, pageSize: 2, totalCount: 3, totalPages: 2 },
    });
    expect(result.success && result.value.items.map((store) => store.identifier.key)).toEqual([
      'espoo',
    ]);
    expect(searchInventorySources).toHaveBeenCalledTimes(1);
  });

  it('gets a store by its identifier from the same entry', async () => {
    await keys(createCapability());

    const result = await createCapability().getById({ identifier: { key: 'turku' } });

    expect(result).toMatchObject({ success: true, value: { name: 'Turku' } });
    expect(searchInventorySources).toHaveBeenCalledTimes(1);
  });

  it('reports a store that does not exist or is disabled as not found', async () => {
    searchInventorySources.mockResolvedValue({ items: [DISABLED], total_count: 1 });

    for (const key of ['closed', 'unknown']) {
      expect(await createCapability().getById({ identifier: { key } })).toMatchObject({
        success: false,
        error: { type: 'NotFound', identifier: { key } },
      });
    }
  });

  it('still answers when the cache is unavailable', async () => {
    vi.spyOn(cache, 'get').mockRejectedValue(new Error('cache down'));
    vi.spyOn(cache, 'put').mockRejectedValue(new Error('cache down'));

    expect(await keys(createCapability())).toEqual(['helsinki', 'espoo', 'turku']);
  });
});

describe('MagentoClient.searchInventorySources', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads MSI sources over the admin REST channel', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ items: [HELSINKI], total_count: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = new MagentoClient(config, createInitialRequestContext());
    const params = new URLSearchParams({ 'searchCriteria[pageSize]': '500' });

    const result = await client.searchInventorySources(params);

    expect(result.items).toEqual([HELSINKI]);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe(
      'https://example.com/rest/default/V1/inventory/sources?searchCriteria%5BpageSize%5D=500',
    );
    expect(init?.method).toBe('GET');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer token' });
  });
});

describe('withMagentoCapabilities store', () => {
  it('wires the store capability when enabled', () => {
    const client = withMagentoCapabilities(config, { store: { enabled: true } })(
      new NoOpCache(),
      createInitialRequestContext(),
    );

    expect(client.store).toBeInstanceOf(MagentoStoreCapability);
  });
});
