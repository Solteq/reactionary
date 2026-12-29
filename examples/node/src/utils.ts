import {
  createInitialRequestContext,
  ClientBuilder,
  NoOpCache,
  ProductSearchResultItemSchema,
  type RequestContext,
  type Cache,
} from '@reactionary/core';

import type { CommercetoolsConfiguration } from '@reactionary/commercetools';
import { withCommercetoolsCapabilities } from '@reactionary/commercetools';
import { withAlgoliaCapabilities, type AlgoliaConfiguration } from '@reactionary/algolia';
import {
  MagentoCategoryKeyFieldSchema,
  MagentoProductKeyFieldSchema,
  withMagentoCapabilities,
} from '@reactionary/magento';
import type { MagentoConfiguration } from '@reactionary/magento';
import { withMedusaCapabilities } from '@reactionary/medusa';
import { withUnomiCapabilities } from '@reactionary/unomi';
import { withMeilisearchCapabilities, type MeilisearchConfiguration } from '@reactionary/meilisearch';
import { withFakeCapabilities } from '@reactionary/fake';
import type { FakeConfiguration } from '@reactionary/fake';

export function getAlgoliaTestConfiguration() {
  return {
    apiKey: process.env['ALGOLIA_API_KEY'] || '',
    appId: process.env['ALGOLIA_APP_ID'] || '',
    indexName: process.env['ALGOLIA_INDEX'] || '',
    useRecommendationsForBots: process.env['ALGOLIA_USE_RECOMMENDATIONS_FOR_BOTS'] === 'true',
    useBaseIndexNameForEnglishLocale: false,
  } satisfies AlgoliaConfiguration;
}

export function getMeilisearchTestConfiguration() {
  return {
    apiKey: process.env['MEILISEARCH_API_KEY'] || '',
    apiUrl: process.env['MEILISEARCH_API_URL'] || '',
    indexName: process.env['MEILISEARCH_INDEX'] || '',
    useAIEmbedding: process.env['MEILISEARCH_USE_AI_EMBEDDING'] || undefined,
    semanticRatio: process.env['MEILISEARCH_SEMANTIC_RATIO'] ? parseFloat(process.env['MEILISEARCH_SEMANTIC_RATIO']) : 0.5,
    orderIndexName: process.env['MEILISEARCH_ORDER_INDEX'] || 'order',
    useRecommendationsForBots: process.env['MEILISEARCH_USE_RECOMMENDATIONS_FOR_BOTS'] === 'true',
  } satisfies MeilisearchConfiguration;
}

export function getUnomiTestConfiguration() {
  return {
    apiUrl: process.env['UNOMI_API_URL'] || '',
    username: process.env['UNOMI_USERNAME'] || '',
    password: process.env['UNOMI_PASSWORD'] || '',
    scope: process.env['UNOMI_SCOPE'] || '',
    profilePath: process.env['UNOMI_PROFILE_PATH'] || '/cxs/profiles',
  };
}

export function getMedusaTestConfiguration() {
  return {
        publishable_key: process.env['MEDUSA_PUBLISHABLE_KEY'] || '',
        adminApiKey: process.env['MEDUSA_ADMIN_KEY'] || '',
        apiUrl: process.env['MEDUSA_API_URL'] || '',
        defaultCurrency: process.env['MEDUSA_DEFAULT_CURRENCY'] || '',
        allCurrencies: []
    };
}


export function getMagentoTestConfiguration(): MagentoConfiguration {
  return {
    adminApiKey: process.env['MAGENTO_ADMIN_API_KEY'] || '',
    baseUrl: process.env['MAGENTO_BASE_URL'] || '',
    storeCode: process.env['MAGENTO_STORE_CODE'] || '',
    authStoreCode: process.env['MAGENTO_AUTH_STORE_CODE'] || 'default',
    mediaUrl: process.env['MAGENTO_MEDIA_URL'] || undefined,
    mediaSource: process.env['MAGENTO_MEDIA_SOURCE'] === 'EXTERNAL' ? 'EXTERNAL' : 'DEFAULT',
    defaultCurrency: process.env['MAGENTO_DEFAULT_CURRENCY'] || '',
    rootCategoryId: process.env['MAGENTO_ROOT_CATEGORY_ID'] || '2',
    graphqlUrl: process.env['MAGENTO_GRAPHQL_URL'] || undefined,
    reviewRatingCode: process.env['MAGENTO_REVIEW_RATING_CODE'] || undefined,
    productKeyField: MagentoProductKeyFieldSchema.optional().parse(
      process.env['MAGENTO_PRODUCT_KEY_FIELD'] || undefined,
    ),
    categoryKeyField: MagentoCategoryKeyFieldSchema.optional().parse(
      process.env['MAGENTO_CATEGORY_KEY_FIELD'] || undefined,
    ),
    allCurrencies: [],
  };
}

export function getFakeConfiguration(): FakeConfiguration {
  return {
    jitter: {
      mean: 0,
      deviation: 0,
    },
    seeds: {
      product: 1,
      search: 1,
      category: 1,
    },
    featureFlags: {
      flags: [
        {
          key: 'true-flag',
          type: 'boolean',
          enabled: true,
        },
        {
          key: 'string-flag',
          type: 'multivariate',
          variants: ['red', 'green', 'blue'],
          enabledVariant: 'blue',
        }
      ]
    }
  } satisfies FakeConfiguration;
}

export function getCommercetoolsTestConfiguration() {
  return {
    apiUrl: process.env['CTP_API_URL'] || '',
    authUrl: process.env['CTP_AUTH_URL'] || '',
    clientId: process.env['CTP_CLIENT_ID'] || '',
    clientSecret: process.env['CTP_CLIENT_SECRET'] || '',
    projectKey: process.env['CTP_PROJECT_KEY'] || '',
    scopes: (process.env['CTP_SCOPES'] || '')
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x && x.length > 0),

    paymentMethods: [
      {
        identifier: {
          method: 'stripe',
          name: 'Stripe',
          paymentProcessor: 'stripe'
        },
        isPunchOut: false,
        description: 'Stripe payment gateway',

      },
    ],
    facetFieldsForSearch: (process.env['CTP_FACET_FIELDS_FOR_SEARCH'] || '').split(',') || ['category.id' ],
    adminClientId: process.env['CTP_ADMIN_CLIENT_ID'] || undefined,
    adminClientSecret: process.env['CTP_ADMIN_CLIENT_SECRET'] || undefined,
    listPriceChannelKey: process.env['CTP_LIST_PRICE_CHANNEL_KEY'] || undefined,
    customerPriceChannelKey: process.env['CTP_CUSTOMER_PRICE_CHANNEL_KEY'] || undefined,
  } satisfies CommercetoolsConfiguration;
}

// Date.now() alone collides when vitest runs multiple spec files in parallel and their beforeEach
// hooks register the same "testuser+<timestamp>@example.com" in the same millisecond. Add randomness
// so concurrent spec files can't generate the same test identifier.
export function uniqueTestId(): string {
  return `${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
}

export enum PrimaryProvider {
  ALGOLIA = 'Algolia',
  COMMERCETOOLS = 'Commercetools',
  MAGENTO = 'Magento',
  MEDUSA = 'Medusa',
  MEILISEARCH = 'Meilisearch',
  FAKE = 'Fake',
  UNOMI = 'Unomi',
}

export function createClient(provider: PrimaryProvider, contextOverrides: Partial<RequestContext> = {}, cacheProvider: Cache = new NoOpCache()) {
  const context = { ...createInitialRequestContext(), ...contextOverrides };
  let builder = new ClientBuilder(context)
    .withCache(cacheProvider);

    if (provider === PrimaryProvider.MAGENTO) {
      builder = builder.withCapability(
        withMagentoCapabilities(getMagentoTestConfiguration(), {
          cart: { enabled: true  },
          product: { enabled: true },
          category: { enabled: true },
          identity: { enabled: true },
          inventory: { enabled: true },
          price: { enabled: true },
          productSearch: { enabled: true },
          profile: { enabled: true },
          orderSearch: { enabled: true },
          checkout: { enabled: true },
          productAssociations: { enabled: true },
          productRecommendations: { enabled: true },
          productReviews: { enabled: true },
        })
      );
    }

    if (provider === PrimaryProvider.MEDUSA) {
      builder = builder.withCapability(
        withMedusaCapabilities( getMedusaTestConfiguration(), {
          cart: { enabled: true },
          product: { enabled: true },
          category: { enabled: true },
          checkout: { enabled: true },
          identity: { enabled: true },
          inventory: { enabled: true },
          order: { enabled: true },
          price: { enabled: true },
          productSearch: { enabled: true },
          productRecommendations: { enabled: true },
          productAssociations: { enabled: true },
          productAssets: { enabled: true },
          orderSearch: { enabled: true },
          store: { enabled: true },
          profile: { enabled: true },
          personalizationProfile: { enabled: true },
          employee: { enabled: true },
          employeeInvitation: { enabled: true },
          company: { enabled: true },
          companyRegistration: { enabled: true },
        })
      );
    }

    if (provider === PrimaryProvider.FAKE) {
      builder = builder.withCapability(
        withFakeCapabilities( getFakeConfiguration() , {
          price: { enabled: true },
          inventory: { enabled: true },
          product: { enabled: true },
          productReviews: { enabled: true },
          productAssociations: { enabled: true },
          featureFlag: { enabled: true },
        }
      ))
    }

    if (provider === PrimaryProvider.COMMERCETOOLS) {
      builder = builder.withCapability(
        withCommercetoolsCapabilities(getCommercetoolsTestConfiguration(), {
          cart: { enabled: true },
          product: { enabled: true },
          category: { enabled: true },
          checkout: { enabled: true },
          identity: { enabled: true },
          inventory: { enabled: true },
          order: { enabled: true },
          price: { enabled: true },
          productSearch: { enabled: true },
          productAssociations: { enabled: true },
          productAssets: { enabled: true },
          productReviews: { enabled: true },
          productList: { enabled: true },
          orderSearch: { enabled: true },
          companyRegistration: { enabled: true },
          company: { enabled: true },
          employee: { enabled: true },
          employeeInvitation: { enabled: true },
          store: { enabled: true },
          profile: { enabled: true },
          personalizationProfile: { enabled: true },
        })
      );
    }


  if (provider === PrimaryProvider.ALGOLIA) {
    builder = builder.withCapability(
      withAlgoliaCapabilities(getAlgoliaTestConfiguration(), {
        productSearch: { enabled: true },
        productRecommendations: { enabled: true },
      })
    );
  }

  if (provider === PrimaryProvider.UNOMI) {
    builder = builder.withCapability(
      withUnomiCapabilities(getUnomiTestConfiguration(), {
        personalizationProfile: { enabled: true },
        analytics: { enabled: false },
      })
    );

     builder = builder.withCapability(
      withMedusaCapabilities(getMedusaTestConfiguration(), {
        cart: { enabled: true },
        identity: { enabled: true },
      })
    );
  }

  if (provider === PrimaryProvider.MEILISEARCH) {
    builder = builder.withCapability(
      withMeilisearchCapabilities(getMeilisearchTestConfiguration(), {
        productSearch: { enabled: true },
        orderSearch: { enabled: true },
        productRecommendations: { enabled: true },
      }),
    );
    builder = builder.withCapability(
      withMedusaCapabilities(getMedusaTestConfiguration(), {
        cart: { enabled: true },
        identity: { enabled: true },
      })
    );
  }

  return builder.build();
}
