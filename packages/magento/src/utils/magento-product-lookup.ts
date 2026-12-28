import type { MagentoClient } from '../core/client.js';
import type {
  MagentoCategoryKeyField,
  MagentoProductKeyField,
} from '../schema/configuration.schema.js';
import type {
  MagentoCategory,
  MagentoProduct,
} from '../schema/magento.types.js';

function singleFilter(
  field: string,
  value: string,
  conditionType: 'eq' | 'in' = 'eq',
): URLSearchParams {
  const params = new URLSearchParams();
  params.set('searchCriteria[filterGroups][0][filters][0][field]', field);
  params.set('searchCriteria[filterGroups][0][filters][0][value]', value);
  params.set(
    'searchCriteria[filterGroups][0][filters][0][condition_type]',
    conditionType,
  );
  return params;
}

export function searchOneBy(field: string, value: string): URLSearchParams {
  const params = singleFilter(field, value);
  params.set('searchCriteria[pageSize]', '1');
  return params;
}

export function searchOneByKey(
  keyField: MagentoProductKeyField | MagentoCategoryKeyField,
  key: string,
): URLSearchParams | null {
  // MySQL compares entity_id with the leading digits of a string, so '56-abc' would find 56.
  if (keyField === 'entity_id' && !/^[1-9]\d*$/.test(key)) {
    return null;
  }
  return searchOneBy(keyField, key);
}

/** The Magento catalogue endpoints key off SKU, so a product key is resolved to one. */
export async function resolveProductSku(
  magentoApi: MagentoClient,
  key: string,
  keyField: MagentoProductKeyField = 'external_id',
): Promise<string | null> {
  if (keyField === 'sku') {
    return key;
  }
  if (keyField === 'entity_id') {
    const params = searchOneByKey(keyField, key);
    const found = params ? await magentoApi.searchProducts(params) : undefined;
    return found?.items?.[0]?.sku ?? null;
  }

  const byExternalId = searchOneBy('external_id', key);

  try {
    const result = await magentoApi.searchProducts(byExternalId);
    const product = result.items?.[0];
    if (product?.sku) {
      return product.sku;
    }
  } catch {
    // fall through to the other resolution strategies
  }

  if (/^\d+$/.test(key)) {
    const byEntityId = searchOneBy('entity_id', key);
    try {
      const result = await magentoApi.searchProducts(byEntityId);
      const product = result.items?.[0];
      if (product?.sku) {
        return product.sku;
      }
    } catch {
      return null;
    }
  }

  return key;
}

export async function fetchProductsBySkus(
  magentoApi: MagentoClient,
  skus: string[],
): Promise<MagentoProduct[]> {
  if (skus.length === 0) {
    return [];
  }

  const params = singleFilter('sku', skus.join(','), 'in');
  params.set('searchCriteria[pageSize]', String(skus.length));

  const result = await magentoApi.searchProducts(params);
  const found = result.items ?? [];

  // Preserve the order the caller asked for; Magento returns catalogue order.
  const bySku = new Map(found.map((product) => [product.sku, product]));
  return skus
    .map((sku) => bySku.get(sku))
    .filter((product): product is MagentoProduct => product !== undefined);
}

export async function fetchProductsInCategory(
  magentoApi: MagentoClient,
  categoryId: string,
  limit: number,
): Promise<MagentoProduct[]> {
  const params = singleFilter('category_id', categoryId);
  params.set('searchCriteria[pageSize]', String(limit));
  params.set('searchCriteria[currentPage]', '1');

  const result = await magentoApi.searchProducts(params);
  return result.items ?? [];
}

/** Magento has no notion of a product collection, so a collection name is resolved against the category tree. */
export async function findCategoryByName(
  magentoApi: MagentoClient,
  collectionName: string,
  keyField: MagentoCategoryKeyField = 'external_id',
): Promise<MagentoCategory | null> {
  const client = await magentoApi.getClient();

  const searches = [
    searchOneByKey(keyField, collectionName),
    searchOneBy('url_key', collectionName),
    searchOneBy('name', collectionName),
  ].filter((params) => params !== null);

  for (const params of searches) {
    try {
      const response = await client.store.category.list(params);
      const category = response.items?.[0];
      if (category) {
        return category;
      }
    } catch {
      // try the next search
    }
  }

  return null;
}
