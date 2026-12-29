import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCache, createInitialRequestContext } from '@reactionary/core';
import { withBazaarvoiceCapabilities } from '../core/initialize.js';
import { BazaarvoiceConfigurationSchema } from '../schema/configuration.schema.js';

const config = BazaarvoiceConfigurationSchema.parse({ passKey: 'key', apiUrl: 'https://bv.invalid' });

describe('Bazaarvoice cache entries per language', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ HasErrors: false, Results: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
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
    return withBazaarvoiceCapabilities(config, { productReviews: { enabled: true } })(cache, context);
  };
  type Shop = ReturnType<typeof shop>;

  const product = { key: 'p' };
  const reads: Array<[string, (client: Shop) => Promise<unknown>]> = [
    ['getRatingSummary', (client) => client.productReviews.getRatingSummary({ product })],
    ['findReviews', (client) => client.productReviews.findReviews({ product })],
  ];

  it.each(reads)('%s asks Bazaarvoice once per language', async (_name, read) => {
    expect(await read(shop('en-US'))).toMatchObject({ success: true, meta: { cache: { hit: false } } });
    expect(await read(shop('da-DK'))).toMatchObject({ success: true, meta: { cache: { hit: false } } });
    expect(await read(shop('en-US'))).toMatchObject({ success: true, meta: { cache: { hit: true } } });

    const locales = fetchMock.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('Locale'));
    expect(locales).toEqual(['en_US', 'da_DK']);
  });
});
