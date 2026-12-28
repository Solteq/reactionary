import type { MagentoCategoryKeyField } from '../schema/configuration.schema.js';
import type { MagentoCategory } from '../schema/magento.types.js';

export function getCategoryKey(
  category: MagentoCategory,
  keyField: MagentoCategoryKeyField = 'external_id',
): string {
  if (keyField === 'entity_id') {
    return String(category.id);
  }
  const externalId = category.custom_attributes?.find((a) => a.attribute_code === 'external_id')?.value;
  return String(externalId || category.id);
}
