import type {
  AnyStoreSchema,
  FulfillmentCenterIdentifier,
  RequestContext,
  Store,
  StoreFactory,
  StoreIdentifier,
  StoreSchema,
} from '@reactionary/core';
import type * as z from 'zod';
import type { MagentoStoreSource } from '../../schema/magento.schema.js';

export type { MagentoSource, MagentoSourceList } from '../../schema/magento.types.js';

/**
 * Maps a Magento MSI inventory source onto the core Store model. Storefronts
 * that need address, opening hours or custom `extension_attributes` subclass
 * this with a `StoreSchema.safeExtend(...)` schema, override `parseStore`, and
 * spread `parseSource(data)` into their extended result. The source holds the
 * fields of `MagentoStoreSourceSchema`; for others, such as `phone`, override
 * `sourceSchema` in the capability.
 */
export class MagentoStoreFactory<
  TStoreSchema extends AnyStoreSchema = typeof StoreSchema,
> implements StoreFactory<TStoreSchema>
{
  public readonly storeSchema: TStoreSchema;

  constructor(storeSchema: TStoreSchema) {
    this.storeSchema = storeSchema;
  }

  protected parseSource(data: MagentoStoreSource): Store {
    const identifier = {
      key: data.source_code,
    } satisfies StoreIdentifier;

    const fulfillmentCenter = {
      key: data.source_code,
    } satisfies FulfillmentCenterIdentifier;

    return {
      identifier,
      name: data.name,
      fulfillmentCenter,
    };
  }

  public parseStore(
    _context: RequestContext,
    data: MagentoStoreSource,
  ): z.output<TStoreSchema> {
    return this.storeSchema.parse(this.parseSource(data));
  }
}
