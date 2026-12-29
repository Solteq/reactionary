import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { BaseCapability } from '../capabilities/base.capability.js';
import type { ClientBuilderFactoryArgs, ClientCapabilities } from '../client/client-builder.js';
import { Reactionary } from '../decorators/reactionary.decorator.js';
import {
  type Cache,
  type CachePartitionResolver,
  ClientBuilder,
  CloudflareKvCache,
  type CloudflareKvNamespaceLike,
  createInitialRequestContext,
  MemoryCache,
  RedisCache,
  type RequestContext,
  type Result,
  success,
} from '../index.js';

const PRODUCT = { identifier: { key: 'P-1' } };
const AnswerSchema = z.looseObject({ identifier: z.object({ key: z.string() }), text: z.string() });
type Answer = z.infer<typeof AnswerSchema>;

class LookupCapability extends BaseCapability {
  public backend = vi.fn(async () => 'answer');
  private writes = vi.spyOn(this.cache, 'put');

  @Reactionary({
    inputSchema: z.looseObject({}),
    outputSchema: AnswerSchema,
    cache: true,
    localeDependentCaching: true,
    currencyDependentCaching: true,
  })
  public async lookup(_query: object): Promise<Result<Answer>> {
    return success({ ...PRODUCT, text: await this.backend() });
  }

  public async readType(id: string): Promise<string | null> {
    return this.cache.get(`product-type:${id}`, z.string());
  }

  public async writeType(id: string, value: string): Promise<void> {
    await this.cache.put(`product-type:${id}`, value, { ttlSeconds: 300, dependencyIds: [`type:${id}`] });
  }

  public async waitForCacheWrites(): Promise<void> {
    await Promise.all(this.writes.mock.results.map(({ value }) => value));
  }

  public dependencyIds(): string[] {
    return this.generateDependencyIdsForModel(PRODUCT);
  }

  protected getResourceName(): string {
    return 'lookup';
  }
}

class RecordingCache extends MemoryCache {
  public keys(): string[] {
    return [...this.entries.keys()];
  }
}

function build(cache: Cache, partition?: CachePartitionResolver, context: RequestContext = createInitialRequestContext()) {
  let lookup: LookupCapability | undefined;
  const client = new ClientBuilder(context)
    .withCapability((args: ClientBuilderFactoryArgs): ClientCapabilities => {
      lookup = new LookupCapability(args.cache, args.context);
      return {};
    })
    .withCache(cache, { partition })
    .build();

  if (!lookup) {
    throw new Error('the capability factory did not run');
  }

  return { client, lookup };
}

async function ask(lookup: LookupCapability) {
  const result = await lookup.lookup({ term: 'drill' });

  if (!result.success) {
    throw new Error(JSON.stringify(result.error));
  }

  await lookup.waitForCacheWrites();

  return { text: result.value.text, hit: result.meta.cache.hit };
}

function deferred() {
  let resolve: (text: string) => void = () => undefined;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

const rejectingPartition: CachePartitionResolver = () =>
  JSON.parse('null', async () => {
    throw new Error('no store');
  });

class FakeRedis {
  public readonly values = new Map<string, string>();
  public readonly sets = new Map<string, Set<string>>();
  public isOpen = true;

  public on() {
    return this;
  }
  public async connect() {
    return this;
  }
  public async get(key: string) {
    return this.values.get(key) ?? null;
  }
  public async sMembers(key: string) {
    return [...(this.sets.get(key) ?? [])];
  }
  public async del(keys: string[]) {
    for (const key of keys) {
      this.values.delete(key);
      this.sets.delete(key);
    }
  }
  public async unlink(keys: string[]) {
    await this.del(keys);
  }
  public async scan(_cursor: string, options: { MATCH: string }) {
    const prefix = options.MATCH.slice(0, -1);
    return { cursor: '0', keys: [...this.values.keys(), ...this.sets.keys()].filter((key) => key.startsWith(prefix)) };
  }
  public async dbSize() {
    return this.values.size;
  }
  public multi() {
    const steps: Array<() => void> = [];
    return {
      set: (key: string, value: string) => steps.push(() => this.values.set(key, value)),
      sAdd: (key: string, member: string) =>
        steps.push(() => this.sets.set(key, new Set([...(this.sets.get(key) ?? []), member]))),
      expire: () => undefined,
      exec: async () => steps.forEach((step) => step()),
    };
  }
}

vi.mock('redis', () => ({ createClient: () => new FakeRedis() }));

class FakeKv implements CloudflareKvNamespaceLike {
  private readonly values = new Map<string, string>();

  public async get(key: string) {
    return this.values.get(key) ?? null;
  }
  public async put(key: string, value: string) {
    this.values.set(key, value);
  }
  public async delete(key: string) {
    this.values.delete(key);
  }
  public async list(options: { prefix?: string | null } = {}) {
    const names = [...this.values.keys()].filter((name) => name.startsWith(options.prefix ?? ''));
    return { keys: names.map((name) => ({ name })), list_complete: true };
  }
}

describe('the partition of a client', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  describe('keys', () => {
    const unpartitioned = [
      'LookupCapability.lookup:8f7c705987e64c5dfa16f16d045bce9c7491438ea9a4db192a01ff6a8da54fe4:da-DK:DKK',
      'product-type:pt-1',
    ];

    it.each<[string, CachePartitionResolver | undefined]>([
      ['without the setting', undefined],
      ['when the partition is undefined', () => undefined],
    ])('are the same as before %s', async (_name, partition) => {
      const cache = new RecordingCache();
      const { lookup } = build(cache, partition);

      await ask(lookup);
      await lookup.writeType('pt-1', 'Drills');

      expect(cache.keys()).toEqual(unpartitioned);
    });

    it('are those of the last withCache', async () => {
      const cache = new RecordingCache();
      const client = new ClientBuilder(createInitialRequestContext())
        .withCache(new MemoryCache(), { partition: () => 'a' })
        .withCache(cache)
        .build();

      expect(client.cache).toBe(cache);
    });

    it('hands out the cache itself without the setting', () => {
      const cache = new MemoryCache();

      expect(build(cache).client.cache).toBe(cache);
    });

    it('all name the partition, also those a capability builds itself', async () => {
      const cache = new RecordingCache();
      const { lookup } = build(cache, () => 'shop a:1');

      await ask(lookup);
      await lookup.writeType('pt-1', 'Drills');

      expect(cache.keys()).toEqual(unpartitioned.map((key) => `partition:shop%20a%3A1:${key}`));
    });

    it('are given the request context of the client', async () => {
      const cache = new RecordingCache();
      const context = createInitialRequestContext();
      context.storeIdentifier = { key: 'store-1' };

      await build(cache, ({ storeIdentifier }) => storeIdentifier.key, context).lookup.writeType('pt-1', 'Drills');

      expect(cache.keys()).toEqual(['partition:store-1:product-type:pt-1']);
    });
  });

  describe.each<[string, () => Cache]>([
    ['MemoryCache', () => new MemoryCache()],
    ['RedisCache', () => new RedisCache('redis://redis.invalid')],
    ['CloudflareKvCache', () => new CloudflareKvCache(new FakeKv())],
    ['CloudflareKvCache with readable keys', () => new CloudflareKvCache(new FakeKv(), { hashKeys: false })],
  ])('with %s', (_name, createCache) => {
    async function filled() {
      const cache = createCache();
      const clients = [undefined, '', 'a', 'a:b', 'a%3Ab'].map((partition) => build(cache, () => partition));

      for (const [index, { lookup }] of clients.entries()) {
        lookup.backend.mockResolvedValue(`answer ${index}`);
        expect(await ask(lookup)).toEqual({ text: `answer ${index}`, hit: false });
        expect(await lookup.readType('pt-1')).toBeNull();
        await lookup.writeType('pt-1', `type ${index}`);
      }

      return { cache, clients };
    }

    it('keeps the entries of partitions apart', async () => {
      const { clients } = await filled();

      for (const [index, { lookup }] of clients.entries()) {
        expect(await ask(lookup)).toEqual({ text: `answer ${index}`, hit: true });
        expect(await lookup.readType('pt-1')).toBe(`type ${index}`);
      }
    });

    it('invalidates an entry in every partition at once, from a client that does not use the cache too', async () => {
      const { cache, clients } = await filled();
      const signedIn = build(cache, () => null);

      await signedIn.client.cache.invalidate(signedIn.lookup.dependencyIds());

      for (const [index, { lookup }] of clients.entries()) {
        expect(await lookup.readType('pt-1')).toBe(`type ${index}`);
        expect((await ask(lookup)).hit).toBe(false);
      }
    });

    it('clears every partition', async () => {
      const { clients } = await filled();

      await clients[2].client.cache.clear();

      for (const { lookup } of clients) {
        expect(await lookup.readType('pt-1')).toBeNull();
        expect((await ask(lookup)).hit).toBe(false);
      }
    });
  });

  describe('when it is null', () => {
    it('neither reads nor writes', async () => {
      const cache = new RecordingCache();
      await ask(build(cache).lookup);
      const before = cache.keys();
      const { lookup } = build(cache, () => null);
      lookup.backend.mockResolvedValue('for the customer');

      expect(await ask(lookup)).toEqual({ text: 'for the customer', hit: false });
      await lookup.writeType('pt-1', 'for the customer');

      expect(cache.keys()).toEqual(before);
    });

    it('stays so after it returns something else again', async () => {
      const cache = new RecordingCache();
      let partition: string | null = null;
      const { lookup } = build(cache, () => partition);

      await lookup.readType('pt-1');
      partition = 'guests';
      await ask(lookup);

      expect((await ask(lookup)).hit).toBe(false);
      expect(cache.keys()).toEqual([]);
    });

    it('does not stop another client of the same builder and cache', async () => {
      const cache = new RecordingCache();
      let partition: string | null = null;
      const builder = new ClientBuilder(createInitialRequestContext()).withCache(cache, { partition: () => partition });
      const put = (client: { cache: Cache }) => client.cache.put('k', 'v', { ttlSeconds: 60, dependencyIds: [] });

      await put(builder.build());
      partition = 'guests';
      await put(builder.build());

      expect(cache.keys()).toEqual(['partition:guests:k']);
    });
  });

  describe('when it changes while a read is under way', () => {
    it.each<[string, string | null | undefined, string | null | undefined]>([
      ['a guest signs in and the client stops caching', 'guests', null],
      ['a guest signs in and gets a partition', 'guests', 'customer-1'],
      ['a customer signs out', 'customer-1', 'guests'],
      ['a customer signs out to the shared keys', 'customer-1', undefined],
    ])('does not store the answer that arrives later: %s', async (_name, before, after) => {
      const cache = new RecordingCache();
      let partition = before;
      const { lookup } = build(cache, () => partition);
      const late = deferred();
      lookup.backend.mockReturnValue(late.promise);

      const asked = ask(lookup);
      await vi.waitFor(() => expect(lookup.backend).toHaveBeenCalled());
      partition = after;
      late.resolve('late');

      expect(await asked).toEqual({ text: 'late', hit: false });
      expect(cache.keys()).toEqual([]);
    });

    it('does not store it after a change there and back that the client saw', async () => {
      const cache = new RecordingCache();
      let partition = 'guests';
      const { lookup } = build(cache, () => partition);
      const late = deferred();
      lookup.backend.mockReturnValue(late.promise);

      const asked = ask(lookup);
      await vi.waitFor(() => expect(lookup.backend).toHaveBeenCalled());
      partition = 'customer-1';
      await lookup.readType('pt-1');
      partition = 'guests';
      late.resolve('late');
      await asked;

      expect(cache.keys()).toEqual([]);
    });

    it('stores nothing when it changed between build and the first use of the cache', async () => {
      const cache = new RecordingCache();
      let partition = 'guests';
      const { lookup } = build(cache, () => partition);

      partition = 'customer-1';
      await ask(lookup);

      expect(cache.keys()).toEqual([]);
    });

    it('still reads what other clients stored in the new partition', async () => {
      const cache = new MemoryCache();
      await build(cache, () => 'customer-1').lookup.writeType('pt-1', 'for the customer');
      let partition = 'guests';
      const { lookup } = build(cache, () => partition);

      expect(await lookup.readType('pt-1')).toBeNull();
      partition = 'customer-1';

      expect(await lookup.readType('pt-1')).toBe('for the customer');
    });
  });

  describe('when the application tracks the sign-in itself', () => {
    function buildForVisitor(cache: Cache, session: RequestContext['session'], visitor: { hasCustomerLogin: boolean }) {
      const context = { ...createInitialRequestContext(), session };
      const built = build(cache, ({ storeIdentifier }) => (visitor.hasCustomerLogin ? null : storeIdentifier.key), context);
      built.lookup.backend.mockImplementation(async () => (session['token'] ? 'for the customer' : 'for guests'));

      return built.lookup;
    }

    it('shares nothing on the request after a sign-in that failed late', async () => {
      const cache = new RecordingCache();
      const { session } = createInitialRequestContext();
      const visitor = { hasCustomerLogin: false };
      const signingIn = buildForVisitor(cache, session, visitor);

      visitor.hasCustomerLogin = true;
      session['token'] = 'customer-token';
      expect(session.identityContext.identity.type).toBe('Anonymous');
      await ask(signingIn);
      const nextRequest = buildForVisitor(cache, session, visitor);

      expect(await ask(nextRequest)).toEqual({ text: 'for the customer', hit: false });
      expect(cache.keys()).toEqual([]);

      const guest = buildForVisitor(cache, createInitialRequestContext().session, { hasCustomerLogin: false });
      expect(await ask(guest)).toEqual({ text: 'for guests', hit: false });
      expect(await ask(nextRequest)).toEqual({ text: 'for the customer', hit: false });
    });
  });

  describe('when it cannot be determined', () => {
    it.each<[string, CachePartitionResolver]>([
      ['throws', () => { throw new Error('no store'); }],
      ['returns an object', () => JSON.parse('{}')],
      ['is async and rejects', rejectingPartition],
      ['returns text that cannot be written in a key', () => '\ud800'],
    ])('does not use the cache and answers the query: the function %s', async (_name, broken) => {
      const cache = new RecordingCache();
      await ask(build(cache).lookup);
      const before = cache.keys();
      let resolver = broken;
      const { lookup } = build(cache, (context) => resolver(context));
      lookup.backend.mockResolvedValue('own answer');

      expect(await ask(lookup)).toEqual({ text: 'own answer', hit: false });
      expect(await lookup.readType('pt-1')).toBeNull();
      resolver = () => 'store';
      await lookup.writeType('pt-1', 'Drills');

      expect(cache.keys()).toEqual(before);
    });

    it('leaves no unhandled rejection when the function is async', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        build(new MemoryCache(), rejectingPartition);
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('logs once per interval rather than once per client', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1e9);
      const broken = () => { throw new Error('no store'); };

      try {
        build(new MemoryCache(), broken);
        build(new MemoryCache(), broken);
        expect(warn).toHaveBeenCalledTimes(1);

        now.mockReturnValue(1e9 + 61_000);
        build(new MemoryCache(), broken);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
      }
    });
  });
});
