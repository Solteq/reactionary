# magento

This library was generated with [Nx](https://nx.dev).

## Which field is the key

`productKeyField` and `categoryKeyField` in the configuration name the Magento field that is the `identifier.key` of a product and of a category. One field decides both the key you get and the field a key is looked up by.

| Setting | Values | Default |
|---|---|---|
| `productKeyField` | `external_id`, `entity_id`, `sku` | `external_id` |
| `categoryKeyField` | `external_id`, `entity_id` | `external_id` |

`external_id` needs an attribute with that code on every product or category, usually filled by the PIM. A store without it uses the numeric Magento ids:

```ts
withMagentoCapabilities(
  { ...configuration, productKeyField: 'entity_id', categoryKeyField: 'entity_id' },
  capabilities,
);
```

- With `entity_id` or `sku` there is no fallback: a key is looked up by that field only.
- With `entity_id`, only enabled products and active categories in the tree of `rootCategoryId` resolve, and a breadcrumb leaves inactive categories out. The rule is for lookups by key: collections, trending and linked products can still list a disabled product. A product that is not visible individually, such as a variant, does resolve: `getBySKU` returns it too, and associations can name it.
- With `entity_id`, the `product.key` of a cart item is not a key you can look up. A Magento cart item carries the SKU and no product id, so `product.key` is the SKU whatever the setting is. A numeric SKU is then read as an entity id and can give a **different product**. `cartItem` in `@reactionary/google-analytics` does such a lookup, so cart events can describe the wrong product. Use `variant.sku` with `getBySKU`, or set `productKeyField` to `sku`.
- With `external_id`, a product or category that has none gets its numeric id as key, and that key is not found again. Search results, the category filter of a search and `parentCategories` of a product use the numeric id.
- Caches and search indexes hold keys. Clear or rebuild them when you change the setting.
- The MCP server and the feeds read the settings from `MAGENTO_PRODUCT_KEY_FIELD` and `MAGENTO_CATEGORY_KEY_FIELD`.
- If you construct `MagentoCategoryFactory` yourself, pass the same `categoryKeyField` as its third argument.

To use another field, override the lookup in a subclass (`findProductByKey`, `findCategoryByKey`, and `resolveProductSku` of the associations, recommendations and reviews capabilities) and the key in the matching factories (for products both `MagentoProductFactory` and `MagentoProductSearchFactory`). For categories, override `translateMagentoIdToCategoryKey` as well.

## Failed lookups

`getById` and `getBySlug` of products and categories return a `Generic` error when Magento cannot be reached or refuses the request (401, 5xx, or a 400 other than for a missing `external_id`), or sends something that is not a result, such as a maintenance page. Product search and breadcrumbs treat a maintenance page the same way. Only an empty search means that there is no such product or category: an empty product from `product.getById`, `NotFound` from the others.

A store that has no `external_id` attribute and sets no key field gets that answer for every key too, and one warning in the log for products and one for categories. Set the key fields there.

## Building

Run `nx build magento` to build the library.

## Running unit tests

Run `nx test magento` to execute the unit tests via [Vitest](https://vitest.dev/).
