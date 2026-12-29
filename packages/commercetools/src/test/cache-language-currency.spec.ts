import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryCache,
  ProductSearchQueryByTermSchema,
  createInitialRequestContext,
  type LanguageContext,
} from '@reactionary/core';
import { withCommercetoolsCapabilities } from '../core/initialize.js';
import { CommercetoolsConfigurationSchema } from '../schema/configuration.schema.js';

const config = CommercetoolsConfigurationSchema.parse({
  projectKey: 'p',
  authUrl: 'https://auth.invalid',
  apiUrl: 'https://api.invalid',
  clientId: 'id',
  clientSecret: 'secret',
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const product = (key: string, attributes: unknown[] = []) => ({
  id: key,
  key,
  version: 1,
  name: { en: `${key} in English`, da: `${key} in Danish` },
  slug: { en: `${key}-en`, da: `${key}-da` },
  attributes,
  productType: { typeId: 'product-type', id: 'type' },
  categories: [],
  masterVariant: { id: 1, sku: key, attributes: [], images: [], prices: [] },
  variants: [],
});

const associations = ['accessories', 'spareparts', 'replacements'].map((name) => ({
  name: `reactionary${name}`,
  value: ['associated'],
}));

function answer(url: URL): Response {
  if (url.hostname === 'auth.invalid') {
    return json({ access_token: 't', refresh_token: 'r', expires_in: 9999, token_type: 'Bearer' });
  }
  if (url.pathname.endsWith('/products/search')) {
    return json({ total: 0, offset: 0, limit: 20, facets: [], results: [] });
  }
  if (url.pathname.endsWith('key=main')) {
    return json(product('main', associations));
  }
  return json(product('associated'));
}

describe('commercetools cache entries per language and currency', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
    fetchMock.mockImplementation(async (input) => answer(new URL(input instanceof Request ? input.url : input)));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  const shop = (language: Partial<LanguageContext> = {}) => {
    const context = createInitialRequestContext();
    Object.assign(context.languageContext, { locale: 'en-US', currencyCode: 'USD' }, language);
    return withCommercetoolsCapabilities(config, {
      productAssociations: { enabled: true },
      productSearch: { enabled: true },
    })(cache, context);
  };
  type Shop = ReturnType<typeof shop>;

  const forProduct = { key: 'main' };
  const reads: Array<[string, (client: Shop) => ReturnType<Shop['productAssociations']['getAccessories']>]> = [
    ['getAccessories', (client) => client.productAssociations.getAccessories({ forProduct, numberOfAccessories: 4 })],
    ['getSpareparts', (client) => client.productAssociations.getSpareparts({ forProduct, numberOfSpareparts: 4 })],
    ['getReplacements', (client) => client.productAssociations.getReplacements({ forProduct, numberOfReplacements: 4 })],
  ];

  it.each(reads)('%s answers each language with its own names', async (_name, read) => {
    expect(await read(shop())).toMatchObject({ success: true, value: [{ product: { name: 'associated in English' } }] });
    expect(await read(shop({ locale: 'da-DK' }))).toMatchObject({
      success: true,
      value: [{ product: { name: 'associated in Danish' } }],
    });
    expect(await read(shop())).toMatchObject({
      success: true,
      value: [{ product: { name: 'associated in English' } }],
      meta: { cache: { hit: true } },
    });
  });

  it('queryByTerm asks again for a price filter in another currency', async () => {
    const search = (client: Shop) =>
      client.productSearch.queryByTerm(
        ProductSearchQueryByTermSchema.parse({
          search: {
            term: 'drill',
            facets: [],
            filters: [],
            paginationOptions: { pageNumber: 1, pageSize: 20 },
            priceFilter: { max: 100 },
          },
        }),
      );

    expect(await search(shop())).toMatchObject({ success: true, meta: { cache: { hit: false } } });
    expect(await search(shop({ currencyCode: 'EUR' }))).toMatchObject({ success: true, meta: { cache: { hit: false } } });
    expect(await search(shop())).toMatchObject({ success: true, meta: { cache: { hit: true } } });
  });
});
