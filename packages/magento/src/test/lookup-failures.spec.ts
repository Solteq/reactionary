import { MemoryCache, createInitialRequestContext } from '@reactionary/core';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestContextTokenStore } from '../core/client.js';
import { withMagentoCapabilities } from '../core/initialize.js';
import type { MagentoConfiguration } from '../schema/configuration.schema.js';

const config: MagentoConfiguration = {
  adminApiKey: 'admin-key',
  baseUrl: 'https://example.com',
  mediaSource: 'DEFAULT',
  defaultCurrency: 'EUR',
  rootCategoryId: '2',
  allCurrencies: ['EUR'],
  storeCode: 'default',
  authStoreCode: 'default',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const found = {
  items: [{ id: 7, sku: 'SKU-7', name: 'Seven', parent_id: 2, custom_attributes: [{ attribute_code: 'external_id', value: 'PIM-7' }] }],
  total_count: 1,
};

describe('a failed lookup of a product or category', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  const context = createInitialRequestContext();

  const shop = (overrides: Partial<MagentoConfiguration> = {}) =>
    withMagentoCapabilities(
      { ...config, ...overrides },
      { product: { enabled: true }, category: { enabled: true } },
    )(new MemoryCache(), context);

  type Shop = ReturnType<typeof shop>;

  const lookups: Array<[string, (client: Shop) => Promise<{ success: boolean; error?: unknown }>]> = [
    ['product.getById', (client) => client.product.getById({ identifier: { key: 'PIM-7' } })],
    ['product.getBySlug', (client) => client.product.getBySlug({ slug: 'seven' })],
    ['category.getById', (client) => client.category.getById({ id: { key: 'PIM-7' } })],
    ['category.getBreadcrumbPathToCategory', (client) => client.category.getBreadcrumbPathToCategory({ id: { key: 'PIM-7' } })],
    ['product.getById by entity_id', () => shop({ productKeyField: 'entity_id' }).product.getById({ identifier: { key: '7' } })],
    ['category.getBySlug', (client) => client.category.getBySlug({ slug: 'seven' })],
  ];

  describe.each(lookups)('%s', (_name, lookup) => {
    it.each([401, 500, 503])('answers HTTP %i with a Generic error', async (status) => {
      fetchSpy.mockImplementation(async () => json({ message: 'no' }, status));
      expect(await lookup(shop())).toMatchObject({ success: false, error: { type: 'Generic' } });
    });

    it('answers a network failure with a Generic error', async () => {
      fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
      expect(await lookup(shop())).toMatchObject({ success: false, error: { type: 'Generic' } });
    });

    it('answers a maintenance page sent as HTTP 200 with a Generic error', async () => {
      fetchSpy.mockImplementation(
        async () => new Response('<html>Back soon</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      );
      expect(await lookup(shop())).toMatchObject({ success: false, error: { type: 'Generic' } });
    });

    it('does not keep the failure', async () => {
      const client = shop();
      fetchSpy.mockImplementationOnce(async () => json({ message: 'down' }, 503));
      fetchSpy.mockImplementation(async () => json(found));
      expect((await lookup(client)).success).toBe(false);
      expect((await lookup(client)).success).toBe(true);
    });
  });

  it('answers a missing admin key with a Generic error', async () => {
    fetchSpy.mockImplementation(async (_url, init) =>
      new Headers(init?.headers).has('Authorization') ? json(found) : json({ message: 'not authorized' }, 401),
    );
    const { product } = shop({ adminApiKey: '' });
    expect(await product.getById({ identifier: { key: 'PIM-7' } })).toMatchObject({ error: { type: 'Generic' } });
    expect(await product.getBySlug({ slug: 'seven' })).toMatchObject({ error: { type: 'Generic' } });
  });

  it('keeps the answers to an empty search', async () => {
    fetchSpy.mockImplementation(async () => json({ items: [], total_count: 0 }));
    const { product, category } = shop();
    expect(await product.getById({ identifier: { key: 'gone' } })).toMatchObject({
      success: true,
      value: { identifier: { key: 'gone' }, mainVariant: { identifier: { sku: '' } } },
    });
    expect(await product.getBySlug({ slug: 'gone' })).toMatchObject({ error: { type: 'NotFound' } });
    expect(await category.getById({ id: { key: 'gone' } })).toMatchObject({ error: { type: 'NotFound' } });
    expect(await category.getBySlug({ slug: 'gone' })).toMatchObject({ error: { type: 'NotFound' } });
  });

  it('searches products with the admin key while a shopper is signed in, also below a base URL that ends in a slash', async () => {
    await new RequestContextTokenStore(context).setItem('customerToken', 'customer-token');
    fetchSpy.mockImplementation(async () => json(found));
    await shop({ baseUrl: 'https://example.com/' }).product.getBySlug({ slug: 'seven' });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/example\.com\/rest\/default\/V1\/products\?/);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer admin-key');
  });
});
