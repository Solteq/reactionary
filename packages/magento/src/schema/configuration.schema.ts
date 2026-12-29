import * as z from 'zod';
import { ExternalIdentityProviderSchema } from '@reactionary/oidc';

export const MagentoProductKeyFieldSchema = z.enum(['external_id', 'entity_id', 'sku']);
export const MagentoCategoryKeyFieldSchema = z.enum(['external_id', 'entity_id']);

export const MagentoConfigurationSchema = z.looseObject({
  adminApiKey: z.string().meta({ description: 'The API key for Magento admin operations. Needed for the few tasks that require admin access.' }),
  baseUrl: z.string().meta({ description: 'The base URL for the Magento installation.' }),
  mediaUrl: z.string().optional().meta({ description: 'The base URL for media files. If not provided, it will be derived from the baseUrl.' }),
  mediaSource: z.enum(['EXTERNAL', 'DEFAULT']).default('DEFAULT').meta({ description: 'Where product imagery is taken from. DEFAULT uses the Magento media gallery. EXTERNAL uses the `original_dam_reference` attribute, which holds the PIM-sorted list of DAM image URLs.' }),
  defaultCurrency: z.string().default(''),
  rootCategoryId: z.string().default('2').meta({ description: 'The ID of the root category in Magento. Typically "2" for the default Magento setup.' }),
  allCurrencies: z.array(z.string()),
  graphqlUrl: z.string().optional().meta({ description: 'The GraphQL endpoint. Defaults to `{baseUrl}/graphql`. Reviews and ratings have no REST equivalent in Magento, so the product reviews capability goes through GraphQL.' }),
  reviewRatingCode: z.string().optional().meta({ description: 'The name of the Magento review rating (as listed by `productReviewRatingsMetadata`) that carries the overall star rating. Defaults to "Rating"; the first available rating is used as a fallback.' }),
  storeCode: z.string().default(''),
  productKeyField: MagentoProductKeyFieldSchema.optional().meta({ description: 'The Magento field that is the key of a product. It decides both the key that is returned and the field a key is looked up by. Defaults to `external_id`, which needs a product attribute with that code. Set `entity_id` (the numeric Magento id) or `sku` for a store without one.' }),
  categoryKeyField: MagentoCategoryKeyFieldSchema.optional().meta({ description: 'The Magento field that is the key of a category. It decides both the key that is returned and the field a key is looked up by. Defaults to `external_id`, which needs a category attribute with that code. Set `entity_id` (the numeric Magento id) for a store without one.' }),
  checkoutAgreementIds: z.array(z.string()).optional().meta({ description: 'Ids of the Magento terms and conditions (Magento_CheckoutAgreements) the shopper accepts when placing an order. Required by stores with "Enable Terms and Conditions" on, which otherwise reject order placement. Sent as the payment method\'s `extension_attributes.agreement_ids`. The storefront must collect the shopper\'s consent before finalizing checkout.' }),
  externalIdentityProviders: z.array(ExternalIdentityProviderSchema).optional().meta({ description: 'OpenID Connect identity providers shoppers can sign in with. Stock Magento has no social login, so reactionary runs the OpenID Connect flow and then creates or finds the customer by verified email and issues a customer token (Adobe\'s documented pattern). The admin API key needs the Magento_Customer::retrieve_tokens permission and the Storefront Compatibility Package (4.7.6 or newer) must be installed.' }),
  authStoreCode: z.string().default('default').meta({ description: 'The store/website scope used for customer authentication and account operations (token, customers/me). Customers typically live on the default website, which may differ from the catalog storeCode.' }),
});

export type MagentoProductKeyField = z.infer<typeof MagentoProductKeyFieldSchema>;
export type MagentoCategoryKeyField = z.infer<typeof MagentoCategoryKeyFieldSchema>;
export type MagentoConfiguration = z.infer<typeof MagentoConfigurationSchema>;
