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
- With `entity_id`, only enabled products and active categories in the tree of `rootCategoryId` resolve. A product that is not visible individually, such as a variant, does resolve: `getBySKU` returns it too, and associations can name it.
- With `entity_id`, the `product.key` of a cart item is not a key you can look up. A Magento cart item carries the SKU and no product id, so `product.key` is the SKU whatever the setting is. Use `variant.sku` with `getBySKU`, or set `productKeyField` to `sku`.
- With `external_id`, a product or category that has none gets its numeric id as key, and that key is not found again. Search results, the category filter of a search and `parentCategories` of a product use the numeric id.
- Caches and search indexes hold keys. Clear or rebuild them when you change the setting.
- The MCP server and the feeds read the settings from `MAGENTO_PRODUCT_KEY_FIELD` and `MAGENTO_CATEGORY_KEY_FIELD`.
- If you construct `MagentoCategoryFactory` yourself, pass the same `categoryKeyField` as its third argument.

To use another field, override the lookup in a subclass (`findProductByKey`, `findCategoryByKey`, and `resolveProductSku` of the associations, recommendations and reviews capabilities) and the key in the matching factories (for products both `MagentoProductFactory` and `MagentoProductSearchFactory`). For categories, override `translateMagentoIdToCategoryKey` as well.

## Building

Run `nx build magento` to build the library.

## Running unit tests

Run `nx test magento` to execute the unit tests via [Vitest](https://vitest.dev/).
