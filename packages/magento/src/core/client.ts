import type { MagentoConfiguration } from '../schema/configuration.schema.js';
import type { RequestContext } from '@reactionary/core';
import type {
  MagentoCheckoutAddress,
  MagentoCheckoutState,
  MagentoCreateProductReviewInput,
  MagentoCreateProductReviewResult,
  MagentoGraphQLError,
  MagentoGraphQLResponse,
  MagentoPaymentMethod,
  MagentoPlaceOrderPayload,
  MagentoProductLink,
  MagentoProductReview,
  MagentoProductReviewRatingMetadata,
  MagentoProductReviewRatingsMetadataQueryResult,
  MagentoProductReviewsQueryResult,
  MagentoProductSearchResult,
  MagentoReviewableProduct,
  MagentoShippingInformationPayload,
  MagentoShippingInformationResult,
  MagentoShippingMethod,
  MagentoSourceSearchResult,
} from '../schema/magento.types.js';
import {
  CREATE_PRODUCT_REVIEW_MUTATION,
  PRODUCT_RATING_SUMMARY_QUERY,
  PRODUCT_REVIEWS_QUERY,
  PRODUCT_REVIEW_RATINGS_METADATA_QUERY,
} from './product-reviews.graphql.js';
import createDebug from 'debug';

const debug = createDebug('reactionary:magento');

export const SESSION_KEY = 'MAGENTO_PROVIDER';

/** A long random password for customers created through external login; nobody ever types it. */
function randomMagentoPassword(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  // The suffix holds every character class Magento's password policy can ask for.
  return `${btoa(String.fromCharCode(...bytes))}Aa1!`;
}

/** URL parsers resolve "." and ".." even when percent-encoded. */
function pathSegment(id: string | number | null | undefined): string {
  const segment = String(id ?? '');
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error(`Not usable as a Magento REST path segment: "${segment}"`);
  }
  return encodeURIComponent(segment);
}

type MagentoSession = {
  customerToken?: string | null;
};

export interface MagentoCustomStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export class RequestContextTokenStore implements MagentoCustomStorage {
  constructor(
    protected context: RequestContext,
    public keyPrefix = '__x'
  ) { }

  private ensureNamespace() {
    if (this.context.session[SESSION_KEY] === undefined) {
      this.context.session[SESSION_KEY] = {} as MagentoSession;
    }
  }

  async getItem(key: string): Promise<string | null> {
    this.ensureNamespace();
    const session = this.context.session[SESSION_KEY] as MagentoSession;
    return (session as any)[`${this.keyPrefix}_${key}`] ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.ensureNamespace();
    const session = this.context.session[SESSION_KEY] as MagentoSession;
    (session as any)[`${this.keyPrefix}_${key}`] = value;
  }

  async removeItem(key: string): Promise<void> {
    this.ensureNamespace();
    const session = this.context.session[SESSION_KEY] as MagentoSession;
    delete (session as any)[`${this.keyPrefix}_${key}`];
  }
}

class MagentoRest {
  protected apiUrl: string;
  constructor(
    private baseUrl: string,
    private storeCode: string,
    private getAuthHeader: () => Promise<Record<string, string>>
  ) {
      this.apiUrl = `${this.baseUrl}/rest/${this.storeCode}`;
   }

  private normalizeUrl(path: string) {
    const base = this.apiUrl.replace(/\/+$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${base}${p}`;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options?: { allowNotFound?: boolean }
  ): Promise<T> {
    const url = this.normalizeUrl(path);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await this.getAuthHeader()),
    };

    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (res.status === 404 && options?.allowNotFound) {
      return undefined as T;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Magento request failed: ${method} ${url} → ${res.status}\n${text}`
      );
    }

    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      return (await res.json()) as T;
    }

    return (await res.text()) as unknown as T;
  }
}

export class MagentoGraphQLResponseError extends Error {
  constructor(public readonly errors: MagentoGraphQLError[]) {
    super(`Magento GraphQL request failed: ${errors.map((e) => e.message).join('; ')}`);
    this.name = 'MagentoGraphQLResponseError';
  }
}

/**
 * Reviews and ratings are absent from the Magento REST API, so they are read
 * and written over GraphQL. The store scope travels in the `Store` header
 * rather than in the path, which is the one structural difference from REST.
 */
export class MagentoGraphQL {
  constructor(
    private endpoint: string,
    private storeCode: string,
    private getAuthHeader: () => Promise<Record<string, string>>
  ) { }

  async request<T>(
    document: string,
    variables?: Record<string, unknown>
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(await this.getAuthHeader()),
    };
    if (this.storeCode) {
      headers['Store'] = this.storeCode;
    }

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: document, variables }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Magento GraphQL request failed: ${this.endpoint} → ${res.status}\n${text}`
      );
    }

    // GraphQL reports failures with a 200 and a populated `errors` array.
    const payload = (await res.json()) as MagentoGraphQLResponse<T>;
    if (payload.errors && payload.errors.length > 0) {
      throw new MagentoGraphQLResponseError(payload.errors);
    }

    if (payload.data === undefined || payload.data === null) {
      throw new Error('Magento GraphQL response contained no data.');
    }

    return payload.data;
  }
}

export class Magento {
  private authRest: MagentoRest;
  private adminRest: MagentoRest;
  constructor(
    private rest: MagentoRest,
    private tokenStore: RequestContextTokenStore,
    authRest?: MagentoRest,
    adminRest?: MagentoRest,
    private graphql?: MagentoGraphQL,
    private adminGraphql?: MagentoGraphQL
  ) {
    this.authRest = authRest ?? rest;
    this.adminRest = adminRest ?? rest;
  }

  private get gql(): MagentoGraphQL {
    if (!this.graphql) {
      throw new Error(
        'Magento GraphQL transport is not configured on this client.'
      );
    }
    return this.graphql;
  }

  private get adminGql(): MagentoGraphQL {
    return this.adminGraphql ?? this.gql;
  }

  public auth = {
    login: async (email: string, password: string) => {
      const token = await this.authRest.request<string>(
        'POST',
        '/V1/integration/customer/token',
        { username: email, password }
      );

      const normalized =
        typeof token === 'string' ? token.replace(/^"|"$/g, '') : String(token);

      await this.tokenStore.setItem('customerToken', normalized);
      return normalized;
    },

    /**
     * Establishes a customer session for a verified external identity, the way Adobe's social login guide does:
     * find the customer by email, create it if there is none, then issue a customer token with the admin key.
     * Needs the Storefront Compatibility Package (4.7.6+) for POST /V1/customers/{id}/token.
     */
    loginWithExternalIdentity: async (identity: { email: string; firstName: string; lastName: string }) =>
      (await this.auth.signInExternalIdentity(identity)).token,

    /** Like loginWithExternalIdentity, and also reports whether this login created the customer. */
    signInExternalIdentity: async (identity: { email: string; firstName: string; lastName: string }) => {
      const params = new URLSearchParams();
      params.set('searchCriteria[filterGroups][0][filters][0][field]', 'email');
      params.set('searchCriteria[filterGroups][0][filters][0][value]', identity.email);
      params.set('searchCriteria[filterGroups][0][filters][0][condition_type]', 'eq');
      params.set('searchCriteria[pageSize]', '1');
      const found = await this.adminRest.request<{ items?: Array<{ id: number }> }>(
        'GET',
        `/V1/customers/search?${params.toString()}`
      );

      let customerId = found.items?.[0]?.id;
      const isNewCustomer = customerId === undefined;
      if (customerId === undefined) {
        const customer = await this.adminRest.request<{ id: number }>('POST', '/V1/customers', {
          customer: { email: identity.email, firstname: identity.firstName, lastname: identity.lastName },
          password: randomMagentoPassword(),
        });
        customerId = customer.id;
      }

      const token = await this.adminRest.request<string>('POST', `/V1/customers/${pathSegment(customerId)}/token`);
      const normalized = typeof token === 'string' ? token.replace(/^"|"$/g, '') : String(token);
      await this.tokenStore.setItem('customerToken', normalized);
      return { token: normalized, isNewCustomer };
    },

    logout: async () => {
      await this.tokenStore.removeItem('customerToken');
    },
  };

  // Catalog and inventory reads go through `adminRest`: these REST routes are
  // admin-only (present in docs/api-admin.json, absent from api-customer.json
  // and api-guest.json), so sending a shopper's customer token gets a 401.
  public store = {
    customer: {
      register: async (customer: any, password?: string) => {
        return this.authRest.request<any>('POST', '/V1/customers', {
          customer,
          password,
        });
      },
      me: async () => {
        return this.authRest.request<any>('GET', '/V1/customers/me');
      },
      update: async (customer: any) => {
        return this.authRest.request<any>('PUT', '/V1/customers/me', { customer });
      },
    },
    product: {
      getBySKU: async (sku: string) => {
        return this.adminRest.request<any>(
          'GET',
          `/V1/products/${pathSegment(sku)}`
        );
      },
      search: async (params: URLSearchParams) => {
        return this.adminRest.request<any>(
          'GET',
          `/V1/products?${params.toString()}`
        );
      },
      getLinks: async (sku: string, linkType: string) => {
        return this.adminRest.request<MagentoProductLink[]>(
          'GET',
          `/V1/products/${pathSegment(sku)}/links/${pathSegment(linkType)}`
        );
      },
    },
    productReviews: {
      getSummary: async (sku: string) => {
        return this.adminGql.request<MagentoProductReviewsQueryResult>(
          PRODUCT_RATING_SUMMARY_QUERY,
          { sku }
        );
      },
      list: async (sku: string, pageSize: number, currentPage: number) => {
        return this.adminGql.request<MagentoProductReviewsQueryResult>(
          PRODUCT_REVIEWS_QUERY,
          { sku, pageSize, currentPage }
        );
      },
      getRatingsMetadata: async () => {
        return this.gql.request<MagentoProductReviewRatingsMetadataQueryResult>(
          PRODUCT_REVIEW_RATINGS_METADATA_QUERY
        );
      },
      create: async (input: MagentoCreateProductReviewInput) => {
        return this.gql.request<MagentoCreateProductReviewResult>(
          CREATE_PRODUCT_REVIEW_MUTATION,
          { input }
        );
      },
    },
    category: {
      getById: async (categoryId: string) => {
        return this.adminRest.request<any>('GET', `/V1/categories/${pathSegment(categoryId)}`);
      },
      getByExternalId: async (externalId: string) => {

        const params = new URLSearchParams();
        params.set('searchCriteria[filterGroups][0][filters][0][field]', 'external_id');
        params.set('searchCriteria[filterGroups][0][filters][0][value]', externalId);
        params.set('searchCriteria[filterGroups][0][filters][0][condition_type]', 'eq');
        params.set('searchCriteria[pageSize]', '1');
        const response = await this.adminRest.request<any>('GET', `/V1/categories/list?${params.toString()}`);
        return response.items?.[0] || null;
      },
      list: async (params: URLSearchParams) => {
        return this.adminRest.request<any>('GET', `/V1/categories/list?${params.toString()}`);
      },
    },
    inventory: {
      getStockStatus: async (sku: string) => {
        return this.adminRest.request<any>('GET', `/V1/stockStatuses/${pathSegment(sku)}`);
      },
      getSourceItems: async (params: URLSearchParams) => {
        return this.adminRest.request<any>('GET', `/V1/inventory/source-items?${params.toString()}`);
      },
      searchSources: async (params: URLSearchParams) => {
        return this.adminRest.request<MagentoSourceSearchResult>(
          'GET',
          `/V1/inventory/sources?${params.toString()}`
        );
      },
    },
    order: {
      list: async (params: URLSearchParams) => {
        return this.adminRest.request<any>('GET', `/V1/orders?${params.toString()}`);
      },
      get: async (id: string) => {
        return this.adminRest.request<any>(
          'GET',
          `/V1/orders/${pathSegment(id)}`,
          undefined,
          { allowNotFound: true }
        );
      },
    },
    checkout: {
      estimateShippingMethods: async (
        cartId: string | null,
        address: MagentoCheckoutAddress,
        customerToken?: string | null,
      ) => {
        const body = { address };
        if (customerToken) {
          return this.rest.request<MagentoShippingMethod[]>('POST', '/V1/carts/mine/estimate-shipping-methods', body);
        }
        return this.rest.request<MagentoShippingMethod[]>('POST', `/V1/guest-carts/${pathSegment(cartId)}/estimate-shipping-methods`, body);
      },
      getPaymentMethods: async (
        cartId: string | null,
        customerToken?: string | null,
      ) => {
        if (customerToken) {
          return this.rest.request<MagentoPaymentMethod[]>('GET', '/V1/carts/mine/payment-methods');
        }
        return this.rest.request<MagentoPaymentMethod[]>('GET', `/V1/guest-carts/${pathSegment(cartId)}/payment-methods`);
      },
      setShippingInformation: async (
        cartId: string | null,
        payload: MagentoShippingInformationPayload,
        customerToken?: string | null,
      ) => {
        if (customerToken) {
          return this.rest.request<MagentoShippingInformationResult>('POST', '/V1/carts/mine/shipping-information', payload);
        }
        return this.rest.request<MagentoShippingInformationResult>('POST', `/V1/guest-carts/${pathSegment(cartId)}/shipping-information`, payload);
      },
      setBillingAddress: async (
        cartId: string | null,
        address: MagentoCheckoutAddress,
        customerToken?: string | null,
      ) => {
        const body = { address };
        if (customerToken) {
          return this.rest.request<number>('POST', '/V1/carts/mine/billing-address', body);
        }
        return this.rest.request<number>('POST', `/V1/guest-carts/${pathSegment(cartId)}/billing-address`, body);
      },
      placeOrder: async (
        cartId: string | null,
        payload: MagentoPlaceOrderPayload,
        customerToken?: string | null,
      ) => {
        if (customerToken) {
          return this.rest.request<number>('POST', '/V1/carts/mine/payment-information', payload);
        }
        return this.rest.request<number>('POST', `/V1/guest-carts/${pathSegment(cartId)}/payment-information`, payload);
      },
    },
    cart: {
      /**
       * Moves a guest cart's items into the signed-in customer's cart (Adobe's recommended step after login).
       * Must run with the customer token already stored.
       */
      mergeGuestCart: async (guestCartId: string) => {
        await this.gql.request<{ mergeCarts: { id: string } }>(
          'mutation MergeGuestCart($source: String!) { mergeCarts(source_cart_id: $source) { id } }',
          { source: guestCartId }
        );
      },
      create: async (customerToken?: string | null) => {
        if (customerToken) {
          const res = await this.rest.request<any>('POST', '/V1/carts/mine');
          return typeof res === 'string' ? res.replace(/^"|"$/g, '') : String(res);
        }
        const res = await this.rest.request<string>('POST', '/V1/guest-carts');
        return res.replace(/^"|"$/g, '');
      },
      get: async (cartId?: string | null, customerToken?: string | null) => {
        if (customerToken) {
          return this.rest.request<any>('GET', '/V1/carts/mine');
        }
        return this.rest.request<any>('GET', `/V1/guest-carts/${pathSegment(cartId)}`);
      },
      getTotals: async (cartId?: string | null, customerToken?: string | null) => {
        if (customerToken) {
          return this.rest.request<any>('GET', '/V1/carts/mine/totals');
        }
        return this.rest.request<any>('GET', `/V1/guest-carts/${pathSegment(cartId)}/totals`);
      },
      addItem: async (cartId: string | null, item: any, customerToken?: string | null) => {
        const id = (cartId && !isNaN(Number(cartId))) ? Number(cartId) : cartId;
        if (customerToken) {
          return this.rest.request<any>('POST', '/V1/carts/mine/items', {
            cartItem: { ...item, quote_id: id }
          });
        }
        return this.rest.request<any>('POST', `/V1/guest-carts/${pathSegment(cartId)}/items`, {
          cartItem: { ...item, quote_id: id, quoteId: id }
        });
      },
      updateItem: async (cartId: string | null, itemId: number, item: any, customerToken?: string | null) => {
        const id = (cartId && !isNaN(Number(cartId))) ? Number(cartId) : cartId;
        if (customerToken) {
          return this.rest.request<any>('PUT', `/V1/carts/mine/items/${pathSegment(itemId)}`, {
            cartItem: { ...item, item_id: itemId, quote_id: id }
          });
        }
        return this.rest.request<any>('PUT', `/V1/guest-carts/${pathSegment(cartId)}/items/${pathSegment(itemId)}`, {
          cartItem: { ...item, item_id: itemId, quote_id: id, quoteId: id }
        });
      },
      removeItem: async (cartId: string | null, itemId: number, customerToken?: string | null) => {
        if (customerToken) {
          return this.rest.request<any>('DELETE', `/V1/carts/mine/items/${pathSegment(itemId)}`);
        }
        return this.rest.request<any>('DELETE', `/V1/guest-carts/${pathSegment(cartId)}/items/${pathSegment(itemId)}`);
      },
      applyCoupon: async (cartId: string | null, couponCode: string, customerToken?: string | null) => {
        if (customerToken) {
          return this.rest.request<any>('PUT', `/V1/carts/mine/coupons/${pathSegment(couponCode)}`);
        }
        return this.rest.request<any>('PUT', `/V1/guest-carts/${pathSegment(cartId)}/coupons/${pathSegment(couponCode)}`);
      },
      removeCoupon: async (cartId: string | null, customerToken?: string | null) => {
        if (customerToken) {
          return this.rest.request<any>('DELETE', '/V1/carts/mine/coupons');
        }
        return this.rest.request<any>('DELETE', `/V1/guest-carts/${pathSegment(cartId)}/coupons`);
      },
    },
  };
}

/**
 * Magento serves GraphQL from a fixed `/graphql` path next to the REST tree,
 * unless the installation was reverse-proxied elsewhere.
 */
export function resolveGraphQLEndpoint(config: MagentoConfiguration): string {
  if (config.graphqlUrl) {
    return config.graphqlUrl;
  }
  return `${config.baseUrl.replace(/\/+$/, '')}/graphql`;
}

export class MagentoAdminClient {
  protected rest: MagentoRest;
  protected client: Magento;

  constructor(config: MagentoConfiguration, context: RequestContext) {
    const authHeader = async () => {
      const headers: Record<string, string> = {};
      const token = (config as any).adminApiKey ?? '';
      if (token) headers['Authorization'] = `Bearer ${token}`;
      return headers;
    };
    this.rest = new MagentoRest(config.baseUrl, config.storeCode, authHeader);
    const authRest = new MagentoRest(config.baseUrl, config.authStoreCode, authHeader);
    const graphql = new MagentoGraphQL(
      resolveGraphQLEndpoint(config),
      config.storeCode,
      authHeader
    );

    this.client = new Magento(
      this.rest,
      new RequestContextTokenStore(context),
      authRest,
      undefined,
      graphql
    );

    if (debug.enabled) debug('MagentoAdminClient created');
  }

  public async getClient(): Promise<Magento> {
    return this.client;
  }
}

export class MagentoClient {
  protected tokenStore: RequestContextTokenStore;
  protected rest: MagentoRest;
  protected authRest: MagentoRest;
  protected adminRest: MagentoRest;
  protected graphql: MagentoGraphQL;
  protected adminGraphql: MagentoGraphQL;
  protected client: Promise<Magento> | undefined;

  constructor(
    protected config: MagentoConfiguration,
    context: RequestContext
  ) {
    this.tokenStore = new RequestContextTokenStore(context);
    this.client = undefined;

    const authHeader = async () => {
      const headers: Record<string, string> = {};

      const customerToken = await this.tokenStore.getItem('customerToken');
      if (customerToken) {
        headers['Authorization'] = `Bearer ${customerToken}`;
        return headers;
      }

      const adminToken = this.config.adminApiKey;
      if (adminToken) {
        headers['Authorization'] = `Bearer ${adminToken}`;
      }

      return headers;
    };

    // Magento's guest-cart routes are anonymous.
    this.rest = new MagentoRest(this.config.baseUrl, this.config.storeCode, async () => {
      const headers: Record<string, string> = {};
      const customerToken = await this.tokenStore.getItem('customerToken');
      if (customerToken) {
        headers['Authorization'] = `Bearer ${customerToken}`;
      }
      return headers;
    });
    this.authRest = new MagentoRest(this.config.baseUrl, this.config.authStoreCode, authHeader);

    const adminAuthHeader = async () => {
      const headers: Record<string, string> = {};
      if (this.config.adminApiKey) {
        headers['Authorization'] = `Bearer ${this.config.adminApiKey}`;
      }
      return headers;
    };
    this.adminRest = new MagentoRest(this.config.baseUrl, this.config.storeCode, adminAuthHeader);
    this.graphql = new MagentoGraphQL(
      resolveGraphQLEndpoint(this.config),
      this.config.storeCode,
      authHeader
    );
    this.adminGraphql = new MagentoGraphQL(
      resolveGraphQLEndpoint(this.config),
      this.config.storeCode,
      adminAuthHeader
    );

    if (debug.enabled) debug('MagentoClient created');
  }

  public async getClient(): Promise<Magento> {
    if (!this.client) {
      this.client = Promise.resolve(
        new Magento(
          this.rest,
          this.tokenStore,
          this.authRest,
          this.adminRest,
          this.graphql,
          this.adminGraphql
        )
      );
    }
    return this.client;
  }

  async login(email: string, password: string) {
    const client = await this.getClient();
    return client.auth.login(email, password);
  }

  /**
   * Signs in a verified external identity (see Magento.auth.loginWithExternalIdentity) and carries a guest cart over.
   * The guest cart id is cleared either way: after login the cart endpoints use /carts/mine, and a stale id would
   * make getSelf report a guest after the next logout.
   */
  async loginWithExternalIdentity(identity: { email: string; firstName: string; lastName: string }) {
    return (await this.signInExternalIdentity(identity)).token;
  }

  /** Like loginWithExternalIdentity, and also reports whether this login created the customer. */
  async signInExternalIdentity(identity: { email: string; firstName: string; lastName: string }) {
    const client = await this.getClient();
    const guestCartId = await this.getActiveCartId();
    const { token, isNewCustomer } = await client.auth.signInExternalIdentity(identity);
    if (guestCartId) {
      try {
        await client.store.cart.mergeGuestCart(guestCartId);
      } catch (err) {
        debug('Could not merge the guest cart after external login:', err);
      }
      await this.clearActiveCartId();
    }
    return { token, isNewCustomer };
  }

  async logout() {
    const client = await this.getClient();
    return client.auth.logout();
  }

  async getMe() {
    const client = await this.getClient();
    return client.store.customer.me();
  }

  async getCustomerToken(): Promise<string | null> {
    return this.tokenStore.getItem('customerToken');
  }

  async getActiveCartId(): Promise<string | null> {
    return this.tokenStore.getItem('activeCartId');
  }

  async setActiveCartId(cartId: string): Promise<void> {
    return this.tokenStore.setItem('activeCartId', cartId);
  }

  async clearActiveCartId(): Promise<void> {
    return this.tokenStore.removeItem('activeCartId');
  }

  async register(customer: any, password?: string) {
    const client = await this.getClient();
    return client.store.customer.register(customer, password);
  }

  async updateMe(customer: any) {
    const client = await this.getClient();
    return client.store.customer.update(customer);
  }

  async searchOrders(params: URLSearchParams) {
    const client = await this.getClient();
    return client.store.order.list(params);
  }

  /** Returns undefined (not a thrown error) when Magento returns a 404 — no order with this entity_id. */
  async getOrderById(id: string): Promise<any> {
    const client = await this.getClient();
    return client.store.order.get(id);
  }

  /** MSI sources are admin-only, so this always uses the admin token. */
  async searchInventorySources(
    params: URLSearchParams
  ): Promise<MagentoSourceSearchResult> {
    const client = await this.getClient();
    return client.store.inventory.searchSources(params);
  }

  async getProductBySKU(sku: string) {
    const client = await this.getClient();
    return client.store.product.getBySKU(sku);
  }

  async resolveProductForSKU(sku: string) {
    return this.getProductBySKU(sku);
  }

  async searchProducts(params: URLSearchParams): Promise<MagentoProductSearchResult> {
    const client = await this.getClient();
    return client.store.product.search(params);
  }

  async getProductLinks(
    sku: string,
    linkType: string,
  ): Promise<MagentoProductLink[]> {
    const client = await this.getClient();
    return client.store.product.getLinks(sku, linkType);
  }

  /** Returns null when no product matches the SKU in the current store scope. */
  async getProductReviewSummary(
    sku: string,
  ): Promise<MagentoReviewableProduct | null> {
    const client = await this.getClient();
    const result = await client.store.productReviews.getSummary(sku);
    return result.products?.items?.[0] ?? null;
  }

  /** Returns null when no product matches the SKU in the current store scope. */
  async getProductReviews(
    sku: string,
    pageSize: number,
    currentPage: number,
  ): Promise<MagentoReviewableProduct | null> {
    const client = await this.getClient();
    const result = await client.store.productReviews.list(
      sku,
      pageSize,
      currentPage,
    );
    return result.products?.items?.[0] ?? null;
  }

  async getProductReviewRatingsMetadata(): Promise<
    MagentoProductReviewRatingMetadata[]
  > {
    const client = await this.getClient();
    const result = await client.store.productReviews.getRatingsMetadata();
    return result.productReviewRatingsMetadata?.items ?? [];
  }

  async createProductReview(
    input: MagentoCreateProductReviewInput,
  ): Promise<MagentoProductReview | null> {
    const client = await this.getClient();
    const result = await client.store.productReviews.create(input);
    return result.createProductReview?.review ?? null;
  }

  async createCart() {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.create(customerToken);
  }

  async getCart(cartId?: string | null) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.get(cartId, customerToken);
  }

  async getCartTotals(cartId?: string | null) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.getTotals(cartId, customerToken);
  }

  async addItemToCart(cartId: string | null, item: any) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.addItem(cartId, item, customerToken);
  }

  async updateCartItem(cartId: string | null, itemId: number, item: any) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.updateItem(cartId, itemId, item, customerToken);
  }

  async removeCartItem(cartId: string | null, itemId: number) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.removeItem(cartId, itemId, customerToken);
  }

  async applyCoupon(cartId: string | null, couponCode: string) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.applyCoupon(cartId, couponCode, customerToken);
  }

  async removeCoupon(cartId: string | null) {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.cart.removeCoupon(cartId, customerToken);
  }

  async estimateShippingMethods(
    cartId: string | null,
    address: MagentoCheckoutAddress,
  ): Promise<MagentoShippingMethod[]> {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.checkout.estimateShippingMethods(cartId, address, customerToken);
  }

  async getPaymentMethods(cartId: string | null): Promise<MagentoPaymentMethod[]> {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.checkout.getPaymentMethods(cartId, customerToken);
  }

  async setShippingInformation(
    cartId: string | null,
    payload: MagentoShippingInformationPayload,
  ): Promise<MagentoShippingInformationResult> {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.checkout.setShippingInformation(cartId, payload, customerToken);
  }

  async setCheckoutBillingAddress(
    cartId: string | null,
    address: MagentoCheckoutAddress,
  ): Promise<number> {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.checkout.setBillingAddress(cartId, address, customerToken);
  }

  async placeOrder(
    cartId: string | null,
    payload: MagentoPlaceOrderPayload,
  ): Promise<number> {
    const client = await this.getClient();
    const customerToken = await this.tokenStore.getItem('customerToken');
    return client.store.checkout.placeOrder(cartId, payload, customerToken);
  }

  async getCheckoutState(cartKey: string): Promise<MagentoCheckoutState> {
    const raw = await this.tokenStore.getItem(`checkoutState:${cartKey}`);
    if (!raw) {
      return {};
    }
    return JSON.parse(raw) as MagentoCheckoutState;
  }

  async setCheckoutState(cartKey: string, state: MagentoCheckoutState): Promise<void> {
    await this.tokenStore.setItem(`checkoutState:${cartKey}`, JSON.stringify(state));
  }
}
