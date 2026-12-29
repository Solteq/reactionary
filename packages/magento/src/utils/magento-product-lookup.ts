import * as z from 'zod';
import { MagentoRequestError, type Magento, type MagentoClient } from '../core/client.js';
import type {
  MagentoConfiguration,
  MagentoProductKeyField,
} from '../schema/configuration.schema.js';
import type {
  MagentoCategory,
  MagentoCategorySearchResult,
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

/** A maintenance page sent as HTTP 200 has no items, which must not count as an empty search. */
export function itemsOf<T>(result: { items: T[] }): T[] {
  if (!Array.isArray(result?.items)) {
    throw new Error('Magento answered a search without a list of items.');
  }
  return result.items;
}

const warnedSettings = new Set<string>();

const MagentoErrorBodySchema = z.object({
  message: z.string().default(''),
  parameters: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).default([]),
});

/**
 * Magento answers HTTP 400 to a filter on an attribute the store does not have:
 * `{ "message": "The \"%1\" attribute name is invalid. ...", "parameters": ["external_id"] }`.
 * The message can be translated, the attribute code is not.
 */
function isMissingExternalId(err: unknown): boolean {
  if (!(err instanceof MagentoRequestError) || err.status !== 400) {
    return false;
  }
  let json: unknown;
  try {
    json = JSON.parse(err.body);
  } catch {
    return false;
  }
  const body = MagentoErrorBodySchema.safeParse(json);
  return (
    body.success &&
    (Object.values(body.data.parameters).includes('external_id') ||
      /(?<![\w=])external_id(?!\w)/.test(body.data.message))
  );
}

export function ignoreMissingExternalId(
  err: unknown,
  setting: 'productKeyField' | 'categoryKeyField',
  config: MagentoConfiguration,
): undefined {
  const isDefault = (config[setting] ?? 'external_id') === 'external_id';
  if (!isDefault || !isMissingExternalId(err)) {
    throw err;
  }
  if (!warnedSettings.has(setting)) {
    warnedSettings.add(setting);
    console.warn(
      `Magento has no external_id attribute, so every key counts as not found. ` +
        `Set ${setting} in the Magento configuration.`,
    );
  }
  return undefined;
}

export function searchOneBy(field: string, value: string): URLSearchParams {
  const params = singleFilter(field, value);
  params.set('searchCriteria[pageSize]', '1');
  return params;
}

function searchEnabledByEntityId(key: string, enabledField: 'status' | 'is_active'): URLSearchParams | null {
  // MySQL compares entity_id with the leading digits of a string, so '56-abc' would find 56.
  if (!/^[1-9]\d*$/.test(key)) {
    return null;
  }
  const params = searchOneBy('entity_id', key);
  params.set('searchCriteria[filterGroups][1][filters][0][field]', enabledField);
  params.set('searchCriteria[filterGroups][1][filters][0][value]', '1');
  params.set('searchCriteria[filterGroups][1][filters][0][condition_type]', 'eq');
  return params;
}

export function searchProductByKey(
  key: string,
  keyField: MagentoProductKeyField = 'external_id',
): URLSearchParams | null {
  return keyField === 'entity_id' ? searchEnabledByEntityId(key, 'status') : searchOneBy(keyField, key);
}

export async function fetchCategoryByKey(
  client: Magento,
  key: string,
  config: MagentoConfiguration,
): Promise<MagentoCategory | null> {
  const byEntityId = config.categoryKeyField === 'entity_id';
  const params = byEntityId ? searchEnabledByEntityId(key, 'is_active') : searchOneBy('external_id', key);
  if (!params) {
    return null;
  }
  const response: MagentoCategorySearchResult = await client.store.category.list(params);
  const category = itemsOf(response)[0] ?? null;
  if (byEntityId && !category?.path?.split('/').includes(config.rootCategoryId)) {
    return null;
  }
  return category;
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
    const params = searchProductByKey(key, keyField);
    if (!params) {
      return null;
    }
    return itemsOf(await magentoApi.searchProducts(params))[0]?.sku ?? null;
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
  config: MagentoConfiguration,
): Promise<MagentoCategory | null> {
  const client = await magentoApi.getClient();

  const findBy = async (field: string): Promise<MagentoCategory | undefined> =>
    (await client.store.category.list(searchOneBy(field, collectionName))).items?.[0];

  const searches = [
    () => fetchCategoryByKey(client, collectionName, config),
    () => findBy('url_key'),
    () => findBy('name'),
  ];

  for (const search of searches) {
    try {
      const category = await search();
      if (category) {
        return category;
      }
    } catch {
      // try the next search
    }
  }

  return null;
}
