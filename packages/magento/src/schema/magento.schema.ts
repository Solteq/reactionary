import { CartIdentifierSchema } from "@reactionary/core";
import * as z from "zod";

export const MagentoCartIdentifierSchema = CartIdentifierSchema.extend({});

export type MagentoCartIdentifier = z.infer<typeof MagentoCartIdentifierSchema>;

/**
 * The part of an inventory source that is cached and given to the store
 * factory. Contact name, e-mail and phone number are left out, so they do not
 * end up in a shared cache.
 */
export const MagentoStoreSourceSchema = z.object({
  source_code: z.string(),
  name: z.string(),
  enabled: z.boolean().optional(),
  latitude: z.number(),
  longitude: z.number(),
  country_id: z.string().nullish(),
  region: z.string().nullish(),
  city: z.string().nullish(),
  street: z.string().nullish(),
  postcode: z.string().nullish(),
  description: z.string().nullish(),
  // PHP serializes an empty attribute map as [].
  extension_attributes: z.record(z.string(), z.unknown()).nullish().catch(undefined),
});

export type MagentoStoreSource = z.infer<typeof MagentoStoreSourceSchema>;
