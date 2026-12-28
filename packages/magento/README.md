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
- With `external_id`, a product or category that has none gets its numeric id as key, and that key is not found again. Search results, the category filter of a search and `parentCategories` of a product use the numeric id.
- Caches and search indexes hold keys. Clear or rebuild them when you change the setting.
- If you construct `MagentoCategoryFactory` yourself, pass the same `categoryKeyField` as its third argument.

To use another field, override the lookup in a subclass (`findProductByKey`, `findCategoryByKey`, and `resolveProductSku` of the associations, recommendations and reviews capabilities) and the key in the matching factories (for products both `MagentoProductFactory` and `MagentoProductSearchFactory`). For categories, override `translateMagentoIdToCategoryKey` as well.

## Building

Run `nx build magento` to build the library.

## Running unit tests

Run `nx test magento` to execute the unit tests via [Vitest](https://vitest.dev/).
