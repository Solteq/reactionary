import { createInitialRequestContext } from '@reactionary/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MagentoClient } from '../core/client.js';
import { MagentoConfigurationSchema } from '../schema/configuration.schema.js';

const config = MagentoConfigurationSchema.parse({
  adminApiKey: 'admin-key',
  baseUrl: 'https://magento.test',
  allCurrencies: ['EUR'],
});

describe('Magento passwords', () => {
  const sent: Array<{ path: string; password: unknown }> = [];

  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      const request = new Request(...args);
      const body = (await request.json()) as { password: unknown };
      sent.push({ path: new URL(request.url).pathname, password: body.password });
      return new Response(JSON.stringify('token'), { headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Magento validates the password. A changed one fails a correct login, and can make a wrong one pass.
  it.each(['password', 'Password1', 'Passw0rd!'])('sends %s unchanged on login and register', async (password) => {
    const client = new MagentoClient(config, createInitialRequestContext());

    await client.login('ada@example.com', password);
    await client.register({ email: 'ada@example.com' }, password);

    expect(sent).toEqual([
      { path: expect.stringContaining('/V1/integration/customer/token'), password },
      { path: expect.stringContaining('/V1/customers'), password },
    ]);
  });
});
