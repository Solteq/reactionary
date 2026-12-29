import { createInitialRequestContext } from '@reactionary/core';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MagentoClient, RequestContextTokenStore } from '../core/client.js';
import type { MagentoConfiguration } from '../schema/configuration.schema.js';

const config: MagentoConfiguration = {
  adminApiKey: 'admin-key',
  baseUrl: 'https://example.com',
  mediaSource: 'DEFAULT',
  defaultCurrency: 'EUR',
  rootCategoryId: '2',
  allCurrencies: ['EUR'],
  storeCode: 'default',
  authStoreCode: 'default',
};

const BASE = 'https://example.com/rest/default';
const address = { country_id: 'FI' };
const shipping = {
  addressInformation: {
    shipping_address: address,
    billing_address: address,
    shipping_method_code: 'flatrate',
    shipping_carrier_code: 'flatrate',
  },
};
const payment = { email: 'a@example.com', paymentMethod: { method: 'checkmo' } };

type Call = (client: MagentoClient, id: string) => Promise<unknown>;
const asItemId = (id: string) => id as unknown as number;

const guestCartCalls: Array<[string, string, Call]> = [
  ['GET', '', (m, id) => m.getCart(id)],
  ['GET', '/totals', (m, id) => m.getCartTotals(id)],
  ['POST', '/items', (m, id) => m.addItemToCart(id, { sku: 'SKU-1', qty: 1 })],
  ['PUT', '/items/7', (m, id) => m.updateCartItem(id, 7, { qty: 2 })],
  ['DELETE', '/items/7', (m, id) => m.removeCartItem(id, 7)],
  ['PUT', '/coupons/SAVE', (m, id) => m.applyCoupon(id, 'SAVE')],
  ['DELETE', '/coupons', (m, id) => m.removeCoupon(id)],
  ['POST', '/estimate-shipping-methods', (m, id) => m.estimateShippingMethods(id, address)],
  ['GET', '/payment-methods', (m, id) => m.getPaymentMethods(id)],
  ['POST', '/shipping-information', (m, id) => m.setShippingInformation(id, shipping)],
  ['POST', '/billing-address', (m, id) => m.setCheckoutBillingAddress(id, address)],
  ['POST', '/payment-information', (m, id) => m.placeOrder(id, payment)],
];

const otherGuestCalls: Array<[string, string, string, Call]> = [
  ['PUT', '/V1/guest-carts/abc/items/', '', (m, id) => m.updateCartItem('abc', asItemId(id), {})],
  ['DELETE', '/V1/guest-carts/abc/items/', '', (m, id) => m.removeCartItem('abc', asItemId(id))],
  ['PUT', '/V1/guest-carts/abc/coupons/', '', (m, id) => m.applyCoupon('abc', id)],
  ['GET', '/V1/orders/', '', (m, id) => m.getOrderById(id)],
  ['GET', '/V1/products/', '', (m, id) => m.getProductBySKU(id)],
  ['GET', '/V1/products/', '/links/related', (m, id) => m.getProductLinks(id, 'related')],
  ['GET', '/V1/products/SKU-1/links/', '', (m, id) => m.getProductLinks('SKU-1', id)],
  ['GET', '/V1/categories/', '', async (m, id) => (await m.getClient()).store.category.getById(id)],
  ['GET', '/V1/stockStatuses/', '', async (m, id) => (await m.getClient()).store.inventory.getStockStatus(id)],
];

const customerCalls: Array<[string, string, string, Call]> = [
  ['PUT', '/V1/carts/mine/items/', '', (m, id) => m.updateCartItem('5', asItemId(id), {})],
  ['DELETE', '/V1/carts/mine/items/', '', (m, id) => m.removeCartItem('5', asItemId(id))],
  ['PUT', '/V1/carts/mine/coupons/', '', (m, id) => m.applyCoupon('5', id)],
];

describe('MagentoClient REST paths', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  async function clientFor(customerToken?: string): Promise<MagentoClient> {
    const context = createInitialRequestContext();
    if (customerToken) {
      await new RequestContextTokenStore(context).setItem('customerToken', customerToken);
    }
    return new MagentoClient(config, context);
  }

  function lastRequest() {
    const [url, init] = fetchSpy.mock.calls.at(-1) ?? [];
    return {
      method: init?.method,
      url: String(url),
      authorization: new Headers(init?.headers).get('Authorization'),
    };
  }

  const cases: Array<[string, string, string, Call, string?]> = [
    ...guestCartCalls.map(
      ([method, suffix, call]): [string, string, string, Call] =>
        [method, '/V1/guest-carts/', suffix, call],
    ),
    ...otherGuestCalls,
    ...customerCalls.map(
      ([method, prefix, suffix, call]): [string, string, string, Call, string] =>
        [method, prefix, suffix, call, 'customer-token'],
    ),
  ];

  describe.each(cases)('%s %s{id}%s', (method, prefix, suffix, call, token) => {
    it('sends an ordinary id unchanged', async () => {
      await call(await clientFor(token), 'aB3-x_9');
      expect(lastRequest()).toMatchObject({ method, url: `${BASE}${prefix}aB3-x_9${suffix}` });
    });

    it('keeps reserved characters inside one segment', async () => {
      await call(await clientFor(token), 'a/../b?c#d');
      expect(lastRequest()).toMatchObject({
        method,
        url: `${BASE}${prefix}a%2F..%2Fb%3Fc%23d${suffix}`,
      });
    });

    it.each(['', '.', '..'])('refuses the id "%s" without a request', async (id) => {
      const client = await clientFor(token);
      await expect(call(client, id)).rejects.toThrow('path segment');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it.each(guestCartCalls)('sends no key to %s /V1/guest-carts/{id}%s', async (_method, _suffix, call) => {
    await call(await clientFor(), 'abc');
    expect(lastRequest().authorization).toBeNull();
  });

  it('sends no key when it creates a guest cart', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('"abc"', { headers: { 'content-type': 'application/json' } }),
    );
    await expect((await clientFor()).createCart()).resolves.toBe('abc');
    expect(lastRequest()).toEqual({
      method: 'POST',
      url: `${BASE}/V1/guest-carts`,
      authorization: null,
    });
  });

  it.each([
    ['carts/mine', (m: MagentoClient) => m.getCart()],
    ['carts/mine/payment-methods', (m: MagentoClient) => m.getPaymentMethods(null)],
  ])('keeps the customer token on %s', async (path, call) => {
    await call(await clientFor('customer-token'));
    expect(lastRequest()).toMatchObject({
      url: `${BASE}/V1/${path}`,
      authorization: 'Bearer customer-token',
    });
  });

  it.each([
    ['a product', (m: MagentoClient) => m.getProductBySKU('SKU-1')],
    ['stock', async (m: MagentoClient) => (await m.getClient()).store.inventory.getStockStatus('SKU-1')],
    ['an order', (m: MagentoClient) => m.getOrderById('1')],
  ])('keeps the admin key for a guest who reads %s', async (_name, call) => {
    await call(await clientFor());
    expect(lastRequest().authorization).toBe('Bearer admin-key');
  });
});
