import { runInNewContext } from 'node:vm';
import * as z from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { BaseCapability } from '../capabilities/base.capability.js';
import { Reactionary } from '../decorators/reactionary.decorator.js';
import {
  createInitialRequestContext,
  MemoryCache,
  success,
  type Result,
} from '../index.js';

const fetchAnswer = vi.fn((query: object) => JSON.stringify(query));

class LookupCapability extends BaseCapability {
  @Reactionary({
    inputSchema: z.looseObject({}),
    outputSchema: z.string(),
    cache: true,
  })
  public async lookup(query: object): Promise<Result<string>> {
    return success(fetchAnswer(query));
  }

  @Reactionary({
    inputSchema: z.looseObject({}),
    outputSchema: z.looseObject({}),
    cache: true,
  })
  public async getProduct(identifier: object): Promise<Result<object>> {
    return success({ identifier });
  }

  public keyFor(query: object): string {
    return this.generateCacheKeyForQuery('scope', query, 'all', 'all');
  }

  protected getResourceName(): string {
    return 'lookup';
  }
}

function createCapability() {
  return new LookupCapability(new MemoryCache(), createInitialRequestContext());
}

class Sku {
  constructor(public readonly key: string) {}
}

const search = { term: 'drill', facets: ['a', 'b'], paginationOptions: { pageNumber: 1, pageSize: 20 } };

describe('cache keys of queries', () => {
  it.each<[string, object, object]>([
    ['a string that looks like two array items', { list: ['a:1,<:s>:b:2'] }, { list: ['a:1', 'b:2'] }],
    ['a string with the JSON separators', { list: ['a","b'] }, { list: ['a', 'b'] }],
    ['a string that looks like another property', { a: '1,b:<:s>:2' }, { a: '1', b: '2' }],
    ['a property name that looks like a property and its value', { 'a:<:s>:1,b': '2' }, { a: '1', b: '2' }],
    ['a string that looks like an escaped quote', { a: 'x\\' }, { a: 'x\\\\' }],
    ['strings with different lone surrogates', { a: '\ud800' }, { a: '\ud801' }],
    ['array items in another order', { concepts: [{ key: 'a' }, { key: 'b' }] }, { concepts: [{ key: 'b' }, { key: 'a' }] }],
    ['a nested array and a flat one', { a: [['x'], 'y'] }, { a: [['x', 'y']] }],
    ['an empty array and an array with undefined', { a: [] }, { a: [undefined] }],
    ['a number and the same text', { a: 1 }, { a: '1' }],
    ['a number and the same bigint', { a: 1 }, { a: 1n }],
    ['a boolean and the same text', { a: true }, { a: 'true' }],
    ['null and the same text', { a: null }, { a: 'null' }],
    ['null and undefined', { a: null }, { a: undefined }],
    ['null and a missing property', { a: null }, {}],
    ['undefined and a missing property', { a: undefined }, {}],
    ['two dates', { a: new Date(0) }, { a: new Date(1) }],
    ['a date and its text', { a: new Date(0) }, { a: new Date(0).toISOString() }],
    ['two maps', { a: new Map([['x', 1]]) }, { a: new Map([['x', 2]]) }],
    ['a map and an array of its entries', { a: new Map([['x', 1]]) }, { a: [['x', 1]] }],
    ['a set and an array of its values', { a: new Set(['x']) }, { a: ['x'] }],
    ['two dates of another realm', { a: runInNewContext('new Date(0)') }, { a: runInNewContext('new Date(1)') }],
    ['two maps of another realm', { a: runInNewContext('new Map([["x", 1]])') }, { a: runInNewContext('new Map([["x", 2]])') }],
    ['two sets of another realm', { a: runInNewContext('new Set(["x"])') }, { a: runInNewContext('new Set(["y"])') }],
    ['two instances of a class', { a: new Sku('x') }, { a: new Sku('y') }],
    ['two URLs', { a: new URL('https://example.com/a') }, { a: new URL('https://example.com/b') }],
  ])('differ for %s', (_name, first, second) => {
    const capability = createCapability();

    expect(capability.keyFor(first)).not.toBe(capability.keyFor(second));
  });

  it.each<[string, object, object]>([
    ['the same content', search, structuredClone(search)],
    [
      'properties in another order, at every level',
      search,
      { paginationOptions: { pageSize: 20, pageNumber: 1 }, facets: ['a', 'b'], term: 'drill' },
    ],
    ['an object without a prototype', { a: '1' }, Object.assign(Object.create(null), { a: '1' })],
    ['a plain object of another realm', { a: { b: 1 } }, { a: runInNewContext('({ b: 1 })') }],
    ['a date of another realm', { a: new Date(5) }, { a: runInNewContext('new Date(5)') }],
    ['two dates of the same moment', { a: new Date(5) }, { a: new Date(5) }],
    ['two instances of a class with the same fields', { a: new Sku('x') }, { a: new Sku('x') }],
  ])('are equal for %s', (_name, first, second) => {
    const capability = createCapability();

    expect(capability.keyFor(first)).toBe(capability.keyFor(second));
  });

  it('makes a key for an invalid date', () => {
    expect(createCapability().keyFor({ a: new Date(Number.NaN) })).toMatch(/^scope:[0-9a-f]{64}:all:all$/);
  });

  it('does not answer a query with the cached result of another', async () => {
    const capability = createCapability();

    await capability.lookup({ list: ['a:1', 'b:2'] });
    const other = await capability.lookup({ list: ['a:1,<:s>:b:2'] });

    expect(other).toMatchObject({ value: JSON.stringify({ list: ['a:1,<:s>:b:2'] }), meta: { cache: { hit: false } } });
  });
});

describe('dependency ids of models', () => {
  const productIdentifier = { key: 'P-1' };
  const productId = 'b4c26e5174ccf81476ea53ac9e3e7c7d038391964f9c51018d53cdc6711b1035';

  it.each<[string, unknown, string]>([
    ['a product identifier', productIdentifier, productId],
    ['a SKU identifier', { sku: 'SKU-1' }, 'fb5a3345aba5d1ccf7d02a88afc173cbd13de9619310eee7d7a1e2b315973b87'],
    ['a text identifier', 'plain', '76f4750b0e35f575fb05af33ed191d7fafcb1814272875b5223bb97bc04d2ac9'],
    [
      'a search identifier, with its properties and lists in any order',
      {
        paginationOptions: { pageSize: 20, pageNumber: 1 },
        filters: [],
        facets: [{ key: 'b', facet: { key: 'f' } }, { key: 'a', facet: { key: 'f' } }],
        term: 'drill',
      },
      'ffc8b4c44c82b5b000760ad54d750be7b003cba235e708a671c107fae14cb82c',
    ],
  ])('keep their published value for %s', (_name, identifier, id) => {
    expect(createCapability().generateDependencyIdsForModel({ identifier })).toEqual([id]);
  });

  it('invalidate an entry stored by a query', async () => {
    const cache = new MemoryCache();
    const capability = new LookupCapability(cache, createInitialRequestContext());
    const hit = async () => {
      const result = await capability.getProduct(productIdentifier);
      return result.success && result.meta.cache.hit;
    };

    expect(await hit()).toBe(false);
    expect(await hit()).toBe(true);
    await cache.invalidate([productId]);
    expect(await hit()).toBe(false);
  });
});
