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
      { product: { enabled: true }, category: { enabled: true }, productSearch: { enabled: true } },
    )(new MemoryCache(), context);

  type Shop = ReturnType<typeof shop>;

  const search = (client: Shop) =>
    client.productSearch.queryByTerm({
      search: { term: 'seven', facets: [], filters: [], paginationOptions: { pageNumber: 1, pageSize: 20 } },
    });

  const lookups: Array<[string, (client: Shop) => Promise<{ success: boolean; error?: unknown }>]> = [
    ['product.getById', (client) => client.product.getById({ identifier: { key: 'PIM-7' } })],
    ['product.getBySlug', (client) => client.product.getBySlug({ slug: 'seven' })],
    ['productSearch.queryByTerm', search],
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

  describe('in a store without the external_id attribute', () => {
    let warn: MockInstance<typeof console.warn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      fetchSpy.mockImplementation(async () =>
        json({ message: 'The "%1" attribute name is invalid. Reset the name and try again.', parameters: ['external_id'] }, 400),
      );
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('answers as for an empty search with nothing set, and names the settings in one warning each', async () => {
      for (const { product, category } of [shop(), shop()]) {
        expect(await product.getById({ identifier: { key: '7' } })).toMatchObject({
          success: true,
          value: { identifier: { key: '7' }, mainVariant: { identifier: { sku: '' } } },
        });
        expect(await category.getById({ id: { key: '7' } })).toMatchObject({ error: { type: 'NotFound' } });
      }
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringContaining('productKeyField'),
        expect.stringContaining('categoryKeyField'),
      ]);
    });

    it.each([
      ['a translated message with parameters', { message: 'Attribuutin nimi "%1" on virheellinen.', parameters: ['external_id'] }],
      ['named parameters', { message: 'Invalid: %attribute', parameters: { attribute: 'external_id' } }],
      ['a message that holds the name', { message: 'Attribuutin nimi "external_id" on virheellinen.' }],
    ])('recognises the attribute in %s', async (_name, body) => {
      fetchSpy.mockImplementation(async () => json(body, 400));
      const { product, category } = shop();
      expect((await product.getById({ identifier: { key: '7' } })).success).toBe(true);
      expect(await category.getById({ id: { key: '7' } })).toMatchObject({ error: { type: 'NotFound' } });
    });

    it.each([
      ['about something else', () => json({ message: 'The store "%1" is not valid.', parameters: ['default'] }, 400)],
      ['about another attribute', () => json({ message: 'The "%1" attribute name is invalid.', parameters: ['my_external_id'] }, 400)],
      ['that repeats the request', () => json({ message: 'Bad request: /V1/products?filters[0][field]=external_id' }, 400)],
      ['without JSON', () => new Response('<html>Bad request external_id</html>', { status: 400 })],
    ])('answers a 400 %s with a Generic error', async (_name, answer) => {
      fetchSpy.mockImplementation(async () => answer());
      const { product, category } = shop();
      expect(await product.getById({ identifier: { key: '7' } })).toMatchObject({ error: { type: 'Generic' } });
      expect(await category.getById({ id: { key: '7' } })).toMatchObject({ error: { type: 'Generic' } });
    });

    it('keeps the error of the breadcrumb and the children', async () => {
      const { category } = shop();
      const id = { key: '7' };
      expect(await category.getBreadcrumbPathToCategory({ id })).toMatchObject({ error: { type: 'Generic' } });
      expect(
        await category.findChildCategories({ parentId: id, paginationOptions: { pageNumber: 1, pageSize: 20 } }),
      ).toMatchObject({ error: { type: 'Generic' } });
    });

    it('answers HTTP 400 for another key field with a Generic error', async () => {
      const { product, category } = shop({ productKeyField: 'entity_id', categoryKeyField: 'entity_id' });
      expect(await product.getById({ identifier: { key: '7' } })).toMatchObject({ error: { type: 'Generic' } });
      expect(await category.getById({ id: { key: '7' } })).toMatchObject({ error: { type: 'Generic' } });
    });
  });

  it('does not keep a parent key read from a maintenance page', async () => {
    const child = { id: 8, parent_id: 7, path: '1/2/7/8', name: 'Eight', custom_attributes: [{ attribute_code: 'external_id', value: '800' }] };
    const parent = { id: 7, parent_id: 2, path: '1/2/7', name: 'Seven', custom_attributes: [{ attribute_code: 'external_id', value: '700' }] };
    let maintenance = true;
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes('/categories/list')) return json({ items: [child], total_count: 1 });
      return maintenance ? new Response('<html>Back soon</html>', { status: 200 }) : json(parent);
    });
    const { category } = shop();
    const id = { key: '800' };
    expect(await category.getById({ id })).toMatchObject({ error: { type: 'Generic' } });
    maintenance = false;
    expect(await category.getById({ id })).toMatchObject({ value: { parentCategory: { key: '700' } } });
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
