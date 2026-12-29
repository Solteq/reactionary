import type * as z from 'zod';
import type { BaseModel } from '../schemas/models/index.js';
import type { RequestContext } from '../schemas/session.schema.js';
import type { Cache, CacheEntryOptions } from './cache.interface.js';

const PARTITION_FAILURE_LOG_INTERVAL_MS = 60_000;

let lastPartitionFailureLoggedAt = Number.NEGATIVE_INFINITY;

/**
 * Says what the cache entries of a client depend on besides what is in their
 * keys, such as the store or the tenant. It is asked when the client is built and
 * at every read and write, until it returns `null`.
 *
 * - A string is made part of every key, so only clients with the same string
 *   share entries. It is readable in the cache, so do not put secrets or
 *   personal data in it.
 * - `undefined` leaves the keys as they are.
 * - `null` stops the client from reading and writing the cache, for good. An
 *   error or any other value counts as `null`.
 *
 * Once the answer has changed, for example because a customer signed in while
 * a query was running, the client reads from the new partition but writes
 * nothing any more: a value fetched before the change can arrive after it.
 */
export type CachePartitionResolver = (context: RequestContext) => string | null | undefined;

export interface ClientCacheOptions {
  /**
   * What the entries of this client depend on besides what is in their keys.
   * Not set by default, which leaves the keys as they are.
   */
  partition?: CachePartitionResolver;
}

/**
 * Gives one client its own part of a cache that it shares with others. Used by
 * `ClientBuilder.withCache(cache, { partition })`, which makes one per client.
 * Do not share an instance between clients, as it remembers what it has seen.
 *
 * `invalidate` and `clear` reach every partition, whatever the partition is.
 */
export class PartitionedCache implements Cache {
  protected firstPrefix: string | undefined;
  protected canRead = true;
  protected canWrite = true;

  /**
   * Observes the first partition. The protected methods are therefore called
   * from the constructor, so an override cannot rely on fields its own subclass
   * initialises.
   */
  constructor(
    protected readonly cache: Cache,
    protected readonly context: RequestContext,
    protected readonly partition: CachePartitionResolver,
  ) {
    this.observePartition();
  }

  public async get<T extends BaseModel>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const prefix = this.observePartition();

    return this.canRead ? this.cache.get(`${prefix}${key}`, schema) : null;
  }

  public async put(key: string, value: unknown, options: CacheEntryOptions): Promise<void> {
    const prefix = this.observePartition();

    if (this.canWrite) {
      await this.cache.put(`${prefix}${key}`, value, options);
    }
  }

  public async invalidate(dependencyIds: Array<string>): Promise<void> {
    return this.cache.invalidate(dependencyIds);
  }

  public async clear(): Promise<void> {
    return this.cache.clear();
  }

  protected observePartition(): string | null {
    const prefix = this.canRead ? this.resolvePrefix() : null;

    if (prefix === null) {
      this.canRead = false;
      this.canWrite = false;
      return null;
    }

    this.firstPrefix ??= prefix;

    if (prefix !== this.firstPrefix) {
      this.canWrite = false;
    }

    return prefix;
  }

  protected resolvePrefix(): string | null {
    try {
      const partition: unknown = this.partition(this.context);

      if (partition === undefined) {
        return '';
      }

      if (partition === null) {
        return null;
      }

      if (typeof partition !== 'string') {
        Promise.resolve(partition).catch(() => undefined);
        throw new TypeError(`Expected a string, null or undefined, got ${typeof partition}`);
      }

      return this.buildPrefix(partition);
    } catch (err) {
      this.reportPartitionFailure(err);
      return null;
    }
  }

  protected reportPartitionFailure(err: unknown): void {
    const now = performance.now();

    if (now - lastPartitionFailureLoggedAt < PARTITION_FAILURE_LOG_INTERVAL_MS) {
      return;
    }

    lastPartitionFailureLoggedAt = now;
    console.warn('The cache partition could not be determined, so the client does not use the cache', err);
  }

  protected buildPrefix(partition: string): string {
    return `partition:${encodeURIComponent(partition)}:`;
  }
}
