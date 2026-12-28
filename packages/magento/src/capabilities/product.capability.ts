import type {
  Cache,
  NotFoundError,
  ProductFactory,
  ProductFactoryOutput,
  ProductFactoryWithOutput,
  ProductQueryById,
  ProductQueryBySKU,
  ProductQueryBySlug,
  RequestContext,
  Result,
} from '@reactionary/core';
import {
  ProductCapability,
  ProductQueryByIdSchema,
  ProductQueryBySKUSchema,
  ProductQueryBySlugSchema,
  ProductSchema,
  Reactionary,
  success,
  error,
} from '@reactionary/core';
import createDebug from 'debug';
import type { MagentoClient } from '../core/client.js';
import type { MagentoConfiguration } from '../schema/configuration.schema.js';
import type { MagentoProductFactory } from '../factories/product/product.factory.js';
import type { MagentoProduct, MagentoProductSearchResult } from '../schema/magento.types.js';
import { ignoreMissingExternalId, itemsOf, searchOneBy, searchProductByKey } from '../utils/magento-product-lookup.js';

const debug = createDebug('reactionary:magento:product');

export class MagentoProductCapability<
  TFactory extends ProductFactory = MagentoProductFactory,
> extends ProductCapability<ProductFactoryOutput<TFactory>> {
  protected config: MagentoConfiguration;
  protected factory: ProductFactoryWithOutput<TFactory>;

  constructor(
    config: MagentoConfiguration,
    cache: Cache,
    context: RequestContext,
    public magentoApi: MagentoClient,
    factory: ProductFactoryWithOutput<TFactory>,
  ) {
    super(cache, context);
    this.config = config;
    this.factory = factory;
  }

  /** Looks a product up by its key. */
  protected async findProductByKey(key: string): Promise<MagentoProduct | undefined> {
    const search = searchProductByKey(key, this.config.productKeyField);
    if (!search) {
      return undefined;
    }
    return this.searchFirstProduct(search);
  }

  protected async searchFirstProduct(search: URLSearchParams): Promise<MagentoProduct | undefined> {
    search.set('searchCriteria[currentPage]', '1');
    const client = await this.magentoApi.getClient();
    const result: MagentoProductSearchResult = await client.store.product.search(search);
    return itemsOf(result)[0];
  }

  @Reactionary({
    inputSchema: ProductQueryByIdSchema,
    outputSchema: ProductSchema,
  })
  public override async getById(
    payload: ProductQueryById,
  ): Promise<Result<ProductFactoryOutput<TFactory>>> {
    const key = payload.identifier.key;

    if (debug.enabled) {
      debug(`Fetching product by ID/key: ${key}`);
    }

    const product = key
      ? await this.findProductByKey(key).catch((err) => ignoreMissingExternalId(err, 'productKeyField', this.config))
      : undefined;
    return success(product ? this.factory.parseProduct(this.context, product) : this.createEmptyProduct(key));
  }

  @Reactionary({
    inputSchema: ProductQueryBySlugSchema,
    outputSchema: ProductSchema.nullable(),
  })
  public override async getBySlug(
    payload: ProductQueryBySlug,
  ): Promise<Result<ProductFactoryOutput<TFactory>, NotFoundError>> {
    if (debug.enabled) {
      debug(`Fetching product by slug(url_key): ${payload.slug}`);
    }

    const product = await this.searchFirstProduct(searchOneBy('url_key', payload.slug));
    if (!product) {
      return error<NotFoundError>({
        type: 'NotFound',
        identifier: payload,
      });
    }

    return success(this.factory.parseProduct(this.context, product));
  }

  @Reactionary({
    inputSchema: ProductQueryBySKUSchema,
    outputSchema: ProductSchema,
  })
  public override async getBySKU(
    payload: ProductQueryBySKU,
  ): Promise<Result<ProductFactoryOutput<TFactory>>> {
    const sku = payload.variant.sku;

    if (debug.enabled) {
      debug(`Fetching product by SKU: ${sku}`);
    }

    const product = await this.magentoApi.getProductBySKU(sku);

    return success(this.factory.parseProduct(this.context, product));
  }
}
