import type { ProductSearchQueryByTerm } from '@reactionary/core';
import { MemoryCache, ProductSchema, createInitialRequestContext } from '@reactionary/core';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { MagentoProductCapability } from '../capabilities/product.capability.js';
import { MagentoClient } from '../core/client.js';
import { withMagentoCapabilities } from '../core/initialize.js';
import { MagentoProductFactory } from '../factories/product/product.factory.js';
import { MagentoConfigurationSchema, type MagentoConfiguration } from '../schema/configuration.schema.js';
import type { MagentoCategory, MagentoProduct } from '../schema/magento.types.js';

const baseConfig: MagentoConfiguration = {
  adminApiKey: 'admin-key',
  baseUrl: 'https://example.com',
  mediaSource: 'DEFAULT',
  defaultCurrency: 'EUR',
  rootCategoryId: '2',
  allCurrencies: ['EUR'],
  storeCode: 'default',
  authStoreCode: 'default',
};

type FakeProduct = Partial<MagentoProduct> & { id: number; sku: string };
type FakeCategory = Partial<MagentoCategory> & { id: number; parent_id: number; path: string };

const attributes = (values: Record<string, string>) =>
  Object.entries(values).map(([attribute_code, value]) => ({ attribute_code, value }));

const products: FakeProduct[] = [
  { id: 1, sku: 'SKU-A', name: 'A', custom_attributes: attributes({ external_id: 'PIM-1', url_key: 'a' }) },
  { id: 2, sku: 'SKU-B', name: 'B', custom_attributes: attributes({ url_key: 'b' }) },
  { id: 4, sku: 'SKU-OFF', name: 'Off', status: 2, custom_attributes: attributes({ external_id: 'PIM-4', url_key: 'off' }) },
  { id: 5, sku: 'SKU-A-RED', name: 'A red', visibility: 1, custom_attributes: attributes({ url_key: 'a-red' }) },
  { id: 3, sku: 'SKU-C', name: 'C', extension_attributes: { external_id: 'PIM-3' }, custom_attributes: attributes({ url_key: 'c' }) },
];

const categories: FakeCategory[] = [
  { id: 10, parent_id: 2, path: '1/2/10', name: 'Ten', custom_attributes: attributes({ external_id: '500', url_key: 'ten' }) },
  { id: 11, parent_id: 10, path: '1/2/10/11', name: 'Eleven', custom_attributes: attributes({ url_key: 'eleven' }) },
  { id: 12, parent_id: 11, path: '1/2/10/11/12', name: 'Twelve', custom_attributes: attributes({ external_id: '512', url_key: 'twelve' }) },
  { id: 13, parent_id: 2, path: '1/2/13', name: 'Closed', is_active: false, custom_attributes: attributes({ external_id: '513', url_key: 'closed' }) },
  { id: 14, parent_id: 13, path: '1/2/13/14', name: 'Below closed', custom_attributes: attributes({ external_id: '514', url_key: 'below-closed' }) },
  { id: 3, parent_id: 1, path: '1/3', name: 'Other root', custom_attributes: [] },
  { id: 90, parent_id: 3, path: '1/3/90', name: 'Other shop', custom_attributes: attributes({ external_id: '590', url_key: 'other' }) },
];

const links = [
  { sku: 'SKU-A', link_type: 'related', linked_product_sku: 'SKU-B', linked_product_type: 'simple', position: 1 },
  { sku: 'SKU-A', link_type: 'related', linked_product_sku: 'SKU-C', linked_product_type: 'simple', position: 2 },
];

/** MySQL compares a numeric column with the leading digits of a string: '2abc' equals 2. */
const mysqlNumber = (value: string) => Number.parseInt(value, 10) || 0;

function matches(entity: FakeProduct | FakeCategory, field: string, value: string, condition: string): boolean {
  if (condition === 'in') {
    return value.split(',').some((one) => matches(entity, field, one, 'eq'));
  }
  switch (field) {
    case 'entity_id':
      return entity.id === mysqlNumber(value);
    case 'parent_id':
      return 'parent_id' in entity && entity.parent_id === mysqlNumber(value);
    case 'sku':
      return 'sku' in entity && entity.sku === value;
    case 'name':
      return entity.name === value;
    case 'is_active':
      return 'path' in entity && (entity.is_active ?? true) === (value === '1');
    case 'status':
      return 'sku' in entity && (entity.status ?? 1) === mysqlNumber(value);
    case 'visibility':
      return 'sku' in entity && (entity.visibility ?? 4) === mysqlNumber(value);
    case 'category_id':
      return true;
    case 'external_id':
      return (
        ('sku' in entity && entity.extension_attributes?.external_id === value) ||
        (entity.custom_attributes ?? []).some((a) => a.attribute_code === field && a.value === value)
      );
    default:
      return (entity.custom_attributes ?? []).some((a) => a.attribute_code === field && a.value === value);
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('the key field of products and categories', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let requests: string[];
  let hasExternalIdAttribute: boolean;

  function list(entities: Array<FakeProduct | FakeCategory>, params: URLSearchParams) {
    let items = entities;
    for (let group = 0; params.has(`searchCriteria[filterGroups][${group}][filters][0][field]`); group++) {
      const prefix = `searchCriteria[filterGroups][${group}][filters][0]`;
      const field = params.get(`${prefix}[field]`) ?? '';
      if (field === 'external_id' && !hasExternalIdAttribute) {
        return json({ message: 'The "external_id" attribute name is invalid.' }, 400);
      }
      items = items.filter((e) =>
        matches(e, field, params.get(`${prefix}[value]`) ?? '', params.get(`${prefix}[condition_type]`) ?? 'eq'),
      );
    }
    return json({ items, total_count: items.length });
  }

  beforeEach(() => {
    requests = [];
    hasExternalIdAttribute = true;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/rest/default/V1', '');
      requests.push(decodeURIComponent(path + url.search));
      if (path === '/graphql') {
        return json({ data: { products: { items: [{ sku: 'any', rating_summary: 80, review_count: 4 }] } } });
      }
      if (path === '/products') return list(products, url.searchParams);
      if (path === '/categories/list') return list(categories, url.searchParams);
      const linkedFrom = path.match(/^\/products\/(.+)\/links\/(.+)$/);
      if (linkedFrom) {
        return json(links.filter((l) => l.sku === linkedFrom[1] && l.link_type === linkedFrom[2]));
      }
      const category = categories.find((c) => path === `/categories/${c.id}`);
      return category ? json(category) : json({ message: 'not found' }, 404);
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function shop(config: Partial<MagentoConfiguration> = {}, cache = new MemoryCache()) {
    return withMagentoCapabilities(
      { ...baseConfig, ...config },
      {
        product: { enabled: true },
        productSearch: { enabled: true },
        category: { enabled: true },
        productAssociations: { enabled: true },
        productRecommendations: { enabled: true },
        productReviews: { enabled: true },
      },
    )(cache, createInitialRequestContext());
  }

  type Shop = ReturnType<typeof shop>;

  const eq = (field: string, value: string) =>
    `searchCriteria[filterGroups][0][filters][0][field]=${field}` +
    `&searchCriteria[filterGroups][0][filters][0][value]=${value}` +
    '&searchCriteria[filterGroups][0][filters][0][condition_type]=eq&searchCriteria[pageSize]=1';

  const eqAnd = (field: string, value: string, scope: string) =>
    eq(field, value) +
    `&searchCriteria[filterGroups][1][filters][0][field]=${scope}` +
    '&searchCriteria[filterGroups][1][filters][0][value]=1' +
    '&searchCriteria[filterGroups][1][filters][0][condition_type]=eq';

  const everything: ProductSearchQueryByTerm = {
    search: { term: '', facets: [], filters: [], paginationOptions: { pageNumber: 1, pageSize: 20 } },
  };

  function unwrap<T>(result: { success: true; value: T } | { success: false; error: unknown }): T {
    if (!result.success) throw new Error(JSON.stringify(result.error));
    return result.value;
  }

  const searchKeys = async (client: Shop) =>
    unwrap(await client.productSearch.queryByTerm(everything)).items.map((item) => item.identifier.key);

  const slugKeys = async (client: Shop) => {
    const keys: Array<string | undefined> = [];
    for (const slug of ['a', 'b', 'c']) {
      keys.push(unwrap(await client.product.getBySlug({ slug }))?.identifier.key);
    }
    return keys;
  };

  const accessoryKeys = async (client: Shop, key: string) =>
    unwrap(await client.productAssociations.getAccessories({ forProduct: { key }, numberOfAccessories: 5 })).map(
      (association) =>
        association.associationReturnType === 'productSearchResultItem' ? association.product.identifier.key : undefined,
    );

  const relatedKeys = async (client: Shop, key: string) =>
    unwrap(
      await client.productRecommendations.getRecommendations({
        algorithm: 'related',
        sourceProduct: { key },
        numberOfRecommendations: 5,
      }),
    ).map((r) => (r.recommendationReturnType === 'productSearchResultItem' ? r.product.identifier.key : undefined));

  const paginationOptions = { pageNumber: 1, pageSize: 20 };

  const keyAndParent = (category: { identifier: { key: string }; parentCategory?: { key: string } }) => [
    category.identifier.key,
    category.parentCategory?.key,
  ];

  describe('with nothing set', () => {
    it('looks a product up by external_id only', async () => {
      const client = shop();
      expect(unwrap(await client.product.getById({ identifier: { key: 'PIM-1' } })).mainVariant.identifier.sku).toBe('SKU-A');
      expect(unwrap(await client.product.getById({ identifier: { key: '2' } })).mainVariant.identifier.sku).toBe('');
      expect(requests).toEqual([
        `/products?${eq('external_id', 'PIM-1')}&searchCriteria[currentPage]=1`,
        `/products?${eq('external_id', '2')}&searchCriteria[currentPage]=1`,
      ]);
    });

    it('emits external_id, else the id, for a product, an association and a recommendation', async () => {
      const client = shop();
      expect(await slugKeys(client)).toEqual(['PIM-1', '2', 'PIM-3']);
      expect(await accessoryKeys(client, 'PIM-1')).toEqual(['2', 'PIM-3']);
      expect(await relatedKeys(client, 'PIM-1')).toEqual(['2', 'PIM-3']);
    });

    it('emits the id for a search result', async () => {
      expect(await searchKeys(shop())).toEqual(['1', '2', '3']);
    });

    it('resolves the SKU of a key by external_id, then entity_id, then the key itself', async () => {
      const client = shop();
      expect(await accessoryKeys(client, '1')).toEqual(['2', 'PIM-3']);
      expect(requests.slice(0, 3)).toEqual([
        `/products?${eq('external_id', '1')}`,
        `/products?${eq('entity_id', '1')}`,
        '/products/SKU-A/links/related',
      ]);
      requests.length = 0;
      expect(await accessoryKeys(client, 'SKU-A')).toEqual(['2', 'PIM-3']);
      expect(requests.slice(0, 2)).toEqual([
        `/products?${eq('external_id', 'SKU-A')}`,
        '/products/SKU-A/links/related',
      ]);
    });

    it('finds a disabled product, an inactive category and one of another tree', async () => {
      const client = shop();
      expect(unwrap(await client.product.getById({ identifier: { key: 'PIM-4' } })).mainVariant.identifier.sku).toBe('SKU-OFF');
      expect(unwrap(await client.category.getById({ id: { key: '513' } })).identifier.key).toBe('513');
      expect(unwrap(await client.category.getById({ id: { key: '590' } })).identifier.key).toBe('590');
    });

    it('looks a category up by external_id only and emits external_id, else the id', async () => {
      const client = shop();
      expect(keyAndParent(unwrap(await client.category.getById({ id: { key: '500' } })))).toEqual(['500', undefined]);
      expect((await client.category.getById({ id: { key: '11' } })).success).toBe(false);
      expect(requests).toEqual([
        `/categories/list?${eq('external_id', '500')}`,
        `/categories/list?${eq('external_id', '11')}`,
      ]);
    });

    it('emits the external_id of the parent, and no parent when that has none', async () => {
      const path = unwrap(await shop().category.getBreadcrumbPathToCategory({ id: { key: '512' } }));
      expect(path.map(keyAndParent)).toEqual([
        ['500', undefined],
        ['11', '500'],
        ['512', undefined],
      ]);
    });

    it('finds the children of a category by its external_id', async () => {
      const client = shop();
      const children = unwrap(await client.category.findChildCategories({ parentId: { key: '500' }, paginationOptions }));
      expect(children.items.map(keyAndParent)).toEqual([['11', '500']]);
      expect((await client.category.findChildCategories({ parentId: { key: '11' }, paginationOptions })).success).toBe(false);
    });

    it('finds a collection and a trending category by external_id, url_key and name', async () => {
      const client = shop();
      await client.productRecommendations.getCollection({ collectionName: 'Eleven', numberOfRecommendations: 5 });
      expect(requests.slice(0, 3)).toEqual([
        `/categories/list?${eq('external_id', 'Eleven')}`,
        `/categories/list?${eq('url_key', 'Eleven')}`,
        `/categories/list?${eq('name', 'Eleven')}`,
      ]);
      expect(requests[3]).toContain('[field]=category_id&searchCriteria[filterGroups][0][filters][0][value]=11&');
    });
  });

  it('treats external_id like nothing set', async () => {
    const client = shop({ productKeyField: 'external_id', categoryKeyField: 'external_id' });
    expect(await searchKeys(client)).toEqual(['1', '2', '3']);
    expect(await slugKeys(client)).toEqual(['PIM-1', '2', 'PIM-3']);
    expect(unwrap(await client.category.getById({ id: { key: '500' } })).identifier.key).toBe('500');
  });

  it('refuses an unknown field', () => {
    expect(() => shop({ productKeyField: 'pim_id' as 'sku' })).toThrow();
  });

  describe.each([
    { field: 'entity_id' as const, keys: ['1', '2', '3'] },
    { field: 'sku' as const, keys: ['SKU-A', 'SKU-B', 'SKU-C'] },
  ])('with productKeyField $field', ({ field, keys }) => {
    let client: Shop;

    beforeEach(() => {
      hasExternalIdAttribute = false;
      client = shop({ productKeyField: field });
    });

    it('emits that field everywhere', async () => {
      expect(await searchKeys(client)).toEqual(keys);
      expect(await slugKeys(client)).toEqual(keys);
      expect(await accessoryKeys(client, keys[0])).toEqual(keys.slice(1));
      expect(await relatedKeys(client, keys[0])).toEqual(keys.slice(1));
    });

    it('finds each emitted key again with one request', async () => {
      for (const key of await searchKeys(client)) {
        requests.length = 0;
        expect(unwrap(await client.product.getById({ identifier: { key } })).identifier.key).toBe(key);
        const lookup = field === 'entity_id' ? eqAnd(field, key, 'status') : eq(field, key);
        expect(requests).toEqual([`/products?${lookup}&searchCriteria[currentPage]=1`]);
      }
    });

    it('never looks at external_id', async () => {
      const product = { key: 'PIM-1' };
      expect(unwrap(await client.product.getById({ identifier: product })).mainVariant.identifier.sku).toBe('');
      await client.productAssociations.getAccessories({ forProduct: product, numberOfAccessories: 5 });
      await client.productReviews.getRatingSummary({ product });
      expect(requests.join()).not.toContain('external_id');
    });

    it('reads the reviews of an emitted key', async () => {
      expect(unwrap(await client.productReviews.getRatingSummary({ product: { key: keys[0] } })).averageRating).toBe(4);
    });
  });

  it('does not find a product or category by the leading digits of a key', async () => {
    const client = shop({ productKeyField: 'entity_id', categoryKeyField: 'entity_id' });
    expect(unwrap(await client.product.getById({ identifier: { key: '2-b' } })).mainVariant.identifier.sku).toBe('');
    expect((await client.category.getById({ id: { key: '10-b' } })).success).toBe(false);
    expect(await accessoryKeys(client, '1-b')).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('resolves only enabled products by entity_id, the variants included', async () => {
    const client = shop({ productKeyField: 'entity_id' });
    const skuOf = async (key: string) =>
      unwrap(await client.product.getById({ identifier: { key } })).mainVariant.identifier.sku;
    expect(await skuOf('4')).toBe('');
    expect(await skuOf('5')).toBe('SKU-A-RED');
    await accessoryKeys(client, '4');
    expect(requests.join()).not.toContain('SKU-OFF');
  });

  it('resolves only active categories of the shop tree by entity_id', async () => {
    const client = shop({ categoryKeyField: 'entity_id' });
    for (const key of ['13', '90']) {
      const id = { key };
      expect(await client.category.getById({ id })).toMatchObject({ error: { type: 'NotFound' } });
      expect(await client.category.getBreadcrumbPathToCategory({ id })).toMatchObject({ error: { type: 'NotFound' } });
      expect((await client.category.findChildCategories({ parentId: id, paginationOptions })).success).toBe(false);
      requests.length = 0;
      const recommendations = await client.productRecommendations.getRecommendations({
        algorithm: 'trendingInCategory',
        sourceCategory: id,
        numberOfRecommendations: 5,
      });
      expect(unwrap(recommendations)).toEqual([]);
      const collection = { collectionName: key, numberOfRecommendations: 5 };
      expect(unwrap(await client.productRecommendations.getCollection(collection))).toEqual([]);
      expect(requests.join()).not.toContain('category_id');
    }
  });

  it('leaves inactive ancestors out of the breadcrumb by entity_id only', async () => {
    const breadcrumb = async (client: Shop, key: string) =>
      unwrap(await client.category.getBreadcrumbPathToCategory({ id: { key } })).map((c) => c.identifier.key);
    expect(await breadcrumb(shop({ categoryKeyField: 'entity_id' }), '14')).toEqual(['14']);
    expect(await breadcrumb(shop(), '514')).toEqual(['513', '514']);
  });

  it('does not share cached category keys between settings', async () => {
    const cache = new MemoryCache();
    const childrenOf = async (client: Shop, key: string) =>
      unwrap(await client.category.findChildCategories({ parentId: { key }, paginationOptions })).items.map(
        (child) => child.identifier.key,
      );
    expect(await childrenOf(shop({}, cache), '500')).toEqual(['11']);
    expect(await cache.get('category_key_to_id:500', z.string())).toBe('10');
    expect(await cache.get('category_id_to_key:10', z.string())).toBe('500');
    expect(await childrenOf(shop({ categoryKeyField: 'entity_id' }, cache), '10')).toEqual(['11']);
    expect(await cache.get('category_id_to_key:10', z.string())).toBe('500');
    expect((await shop({}, cache).category.findChildCategories({ parentId: { key: '10' }, paginationOptions })).success).toBe(false);
  });

  it('gives a failed SKU lookup back as an error and does not cache it', async () => {
    const client = shop({ productKeyField: 'entity_id' });
    fetchSpy.mockImplementationOnce(async () => json({ message: 'down' }, 503));
    const accessories = () => client.productAssociations.getAccessories({ forProduct: { key: '1' }, numberOfAccessories: 5 });
    expect((await accessories()).success).toBe(false);
    expect(unwrap(await accessories())).toHaveLength(2);
  });

  describe('with categoryKeyField entity_id', () => {
    let client: Shop;

    beforeEach(() => {
      hasExternalIdAttribute = false;
      client = shop({ categoryKeyField: 'entity_id' });
    });

    it('emits the id for a category, its parent and its breadcrumb', async () => {
      const path = unwrap(await client.category.getBreadcrumbPathToCategory({ id: { key: '12' } }));
      expect(path.map(keyAndParent)).toEqual([
        ['10', undefined],
        ['11', '10'],
        ['12', '11'],
      ]);
      const top = unwrap(await client.category.findTopCategories({ paginationOptions }));
      expect(top.items.map(keyAndParent)).toEqual([['10', undefined]]);
    });

    it('finds each emitted key and its children again, without reading the parents', async () => {
      expect(keyAndParent(unwrap(await client.category.getById({ id: { key: '12' } })))).toEqual(['12', '11']);
      expect(requests).toEqual([`/categories/list?${eqAnd('entity_id', '12', 'is_active')}`]);
      const children = unwrap(await client.category.findChildCategories({ parentId: { key: '11' }, paginationOptions }));
      expect(children.items.map(keyAndParent)).toEqual([['12', '11']]);
      expect((await client.category.findChildCategories({ parentId: { key: '99' }, paginationOptions })).success).toBe(false);
    });

    it('never looks a collection or a trending category up by external_id', async () => {
      await client.productRecommendations.getCollection({ collectionName: 'Eleven', numberOfRecommendations: 5 });
      await client.productRecommendations.getRecommendations({
        algorithm: 'trendingInCategory',
        sourceCategory: { key: '12' },
        numberOfRecommendations: 5,
      });
      expect(requests.at(-1)).toContain('[field]=category_id&searchCriteria[filterGroups][0][filters][0][value]=12&');
      expect(requests.join()).not.toContain('external_id');
    });
  });

  it('lets a store override the lookup', async () => {
    class BySlugCapability extends MagentoProductCapability {
      protected override async findProductByKey(key: string) {
        const result = await this.magentoApi.searchProducts(
          new URLSearchParams({
            'searchCriteria[filterGroups][0][filters][0][field]': 'url_key',
            'searchCriteria[filterGroups][0][filters][0][value]': key,
          }),
        );
        return result.items[0];
      }
    }
    const config = MagentoConfigurationSchema.parse(baseConfig);
    const context = createInitialRequestContext();
    const capability = new BySlugCapability(
      config,
      new MemoryCache(),
      context,
      new MagentoClient(config, context),
      new MagentoProductFactory(ProductSchema, config),
    );
    expect(unwrap(await capability.getById({ identifier: { key: 'b' } })).mainVariant.identifier.sku).toBe('SKU-B');
  });
});
