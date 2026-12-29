import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCache, createInitialRequestContext } from '@reactionary/core';
import { withMedusaCapabilities } from '../core/initialize.js';
import { MedusaConfigurationSchema } from '../schema/configuration.schema.js';

const config = MedusaConfigurationSchema.parse({
  publishable_key: 'pk',
  adminApiKey: '',
  apiUrl: 'https://medusa.invalid',
  defaultCurrency: 'EUR',
});

function answer(url: URL, locale: string | null): Response {
  const isMain = [...url.searchParams.values()].includes('main');
  const product = isMain
    ? {
        id: 'm',
        external_id: 'main',
        title: 'Main',
        handle: 'main',
        metadata: {
          reactionaryaccessories: 'associated',
          reactionaryspareparts: 'associated',
          reactionaryreplacements: 'associated',
        },
      }
    : {
        id: 'a',
        external_id: 'associated',
        title: `Title for ${locale}`,
        handle: 'associated',
        metadata: {},
        images: [{ url: 'https://img.invalid/a.png' }],
        variants: [],
      };
  return new Response(JSON.stringify({ count: 1, products: [product] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Medusa cache entries per language', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
    fetchMock.mockImplementation(async (input, init) =>
      answer(
        new URL(input instanceof Request ? input.url : input),
        new Headers(init?.headers).get('x-medusa-locale'),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  const shop = (locale: string) => {
    const context = createInitialRequestContext();
    context.languageContext.locale = locale;
    return withMedusaCapabilities(config, { productAssociations: { enabled: true } })(cache, context);
  };
  type Shop = ReturnType<typeof shop>;

  const forProduct = { key: 'main' };
  const reads: Array<[string, (client: Shop) => ReturnType<Shop['productAssociations']['getAccessories']>]> = [
    ['getAccessories', (client) => client.productAssociations.getAccessories({ forProduct, numberOfAccessories: 4 })],
    ['getSpareparts', (client) => client.productAssociations.getSpareparts({ forProduct, numberOfSpareparts: 4 })],
    ['getReplacements', (client) => client.productAssociations.getReplacements({ forProduct, numberOfReplacements: 4 })],
  ];

  it.each(reads)('%s answers each language with its own titles', async (_name, read) => {
    expect(await read(shop('en-US'))).toMatchObject({ success: true, value: [{ product: { name: 'Title for en-US' } }] });
    expect(await read(shop('da-DK'))).toMatchObject({ success: true, value: [{ product: { name: 'Title for da-DK' } }] });
    expect(await read(shop('en-US'))).toMatchObject({
      success: true,
      value: [{ product: { name: 'Title for en-US' } }],
      meta: { cache: { hit: true } },
    });
  });
});
