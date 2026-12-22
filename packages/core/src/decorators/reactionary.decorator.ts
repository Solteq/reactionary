import type { Tracer } from '@opentelemetry/api';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import * as z from 'zod';
import type { BaseCapability } from '../capabilities/base.capability.js';
import {
  REACTIONARY_ENTRYPOINT_METADATA,
  type ReactionaryEntrypointMethod,
} from './reactionary.metadata.js';
import { getReactionaryMeter } from '../metrics/metrics.js';
import { DEFAULT_REACTIONARY_TELEMETRY } from '../metrics/telemetry.js';
import type { ResolvedReactionaryTelemetry } from '../schemas/models/telemetry.model.js';
import { error, success, type Result } from '../schemas/result.js';
import type {
  InvalidInputError,
  InvalidOutputError,
  GenericError,
} from '../schemas/index.js';
import type { RequestContext } from '../schemas/session.schema.js';

const TRACER_NAME = '@reactionary';
const TRACER_VERSION = '0.0.1';

/**
 * A failing cache is reported at most once per decorated method within this
 * interval, so an outage does not log once per request.
 */
const CACHE_FAILURE_LOG_INTERVAL_MS = 60_000;

/**
 * What a call came to: the result, and the cached value it was served from, if it was served from the cache.
 */
interface LoadedResult {
  result: Result<unknown>;
  fromCache: unknown;
}

/**
 * A copy of a result for a call that joined another one, so that callers of the same query do not share one mutable
 * object. Undefined when the result cannot be copied (it holds a function, for example), and such a call is not joined.
 */
function copyOf<T>(value: T): { value: T } | undefined {
  try {
    return { value: structuredClone(value) };
  } catch {
    return undefined;
  }
}

export function getTracer(): Tracer {
  return trace.getTracer(TRACER_NAME, TRACER_VERSION);
}

/**
 * The options associated with annotating a capability function and marking
 * it as a reactionary entrypoint to be called
 */
export class ReactionaryDecoratorOptions {
  /**
   * Whether or not the query is eligible for caching. Queries that depend
   * heavily on personalization, for example, are likely to be a poor fit
   * for caching.
   */
  public cache = false;

  /**
   * Whether or not the cache entry should be variable based on the locale
   * of the context in which it is querried.
   */
  public localeDependentCaching = false;

  /**
   * Whether or not the cache entry should be variable based on the currency
   * of the context in which it is querried.
   */
  public currencyDependentCaching = false;

  /**
   * The number of seconds which a cache entry should be considered valid for the
   * given query.
   */
  public cacheTimeToLiveInSeconds = 60;

  /**
   * The schema for the input (query or mutation) type, for validation purposes
   */
  public inputSchema: z.ZodType = z.unknown();

  /**
   * The schema for the primary output type, for validation purposes
   */
  public outputSchema: z.ZodType = z.unknown();

  /**
   * Optional human-readable title for external surfaces such as MCP tools.
   */
  public title: string | undefined = undefined;

  /**
   * Optional human-readable description for external surfaces such as MCP tools.
   */
  public description: string | undefined = undefined;
}

/**
 * Decorator for capability functions to provide functionality such as caching, tracing and type-checked
 * assertion through Zod. It should only be used with publically accessible queries or mutations on
 * capabilities.
 */
export function Reactionary(options: Partial<ReactionaryDecoratorOptions>) {
  return function (
    target: BaseCapability,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor
  ): PropertyDescriptor {
    const original = descriptor.value;
    const scope = `${target.constructor.name}.${propertyKey.toString()}`;
    const configuration = { ...new ReactionaryDecoratorOptions(), ...options };
    const meter = getReactionaryMeter();
    const attributes = {
      'labels.scope': scope,
    };
    let lastCacheFailureLoggedAt = Number.NEGATIVE_INFINITY;

    // The cached calls that are running, by request context and cache key. Parts of a page that ask for the same thing
    // at the same time (six components that need the same product) then cost one cache read, one backend call and
    // one cache write, and a call that comes after the first has finished is a cache hit as before.
    const running = new WeakMap<RequestContext, Map<string, Promise<LoadedResult>>>();

    // The cache is an optimisation, so a failing read is treated as a miss and
    // a failing write is dropped. Only the first failure within
    // CACHE_FAILURE_LOG_INTERVAL_MS is logged for this method. The interval is
    // measured with the monotonic clock, which wall-clock adjustments do not move.
    const reportCacheFailure = (message: string, err: unknown) => {
      const now = performance.now();
      if (now - lastCacheFailureLoggedAt < CACHE_FAILURE_LOG_INTERVAL_MS) {
        return;
      }
      lastCacheFailureLoggedAt = now;
      console.warn(message, err);
    };

    if (!original) {
      throw new Error(
        '@Reactionary decorator may only be applied to methods on classes extending BaseCapability.'
      );
    }

    descriptor.value = async function (this: BaseCapability, ...args: any[]) {
      const startTime = performance.now();
      let status = 'ok';
      let cacheStatus = 'miss';
      // Resolved without throwing: a method called without its capability
      // (`this` undefined) returns a Generic error from the try below.
      let telemetry: ResolvedReactionaryTelemetry;
      try {
        telemetry = this.getTelemetry();
      } catch {
        telemetry = DEFAULT_REACTIONARY_TELEMETRY;
      }

      const run = async () => {
        if (telemetry.metrics) {
          meter.requestInProgress.add(1, attributes);
        }
        try {
          const input = validateInput(
            args[0],
            configuration.inputSchema,
          );

          if (!input.success) {
            return input;
          }

          const localeCacheKey = configuration.localeDependentCaching
            ? this.context.languageContext?.locale ?? 'all'
            : 'all';
          const currencyCacheKey = configuration.currencyDependentCaching
            ? this.context.languageContext?.currencyCode ?? 'all'
            : 'all';
          const cacheKey = this.generateCacheKeyForQuery(
            scope,
            input.value,
            localeCacheKey,
            currencyCacheKey,
          );
          // Reads the cache and, on a miss, asks the backend and writes the answer to the cache
          const load = async (): Promise<LoadedResult> => {
            let fromCache = null;

            if (configuration.cache) {
              try {
                fromCache = await this.cache.get(
                  cacheKey,
                  configuration.outputSchema as any
                );
              } catch (err) {
                reportCacheFailure(
                  `Cache read failed for '${scope}' and has been treated as a miss`,
                  err,
                );
              }
            }

            if (fromCache) {
              return { result: success(fromCache), fromCache };
            }

            const result = await original.apply(this, [input.value]);
            const r = result as Result<unknown>;

            if (r.success) {
              const dependencyIds = this.generateDependencyIdsForModel(r.value);

              if (configuration.cache) {
                // Not awaited, so a slow cache does not delay the response.
                // A failed write only costs a future cache miss, so it must not
                // surface as an unhandled rejection. The async wrapper also
                // turns a synchronous throw from a custom cache into one.
                const write = async () =>
                  this.cache.put(cacheKey, r.value, {
                    ttlSeconds: configuration.cacheTimeToLiveInSeconds,
                    dependencyIds: dependencyIds,
                  });
                write().catch((err: unknown) =>
                  reportCacheFailure(
                    `Cache write failed for '${scope}' and has been dropped`,
                    err,
                  ),
                );
              }
            }

            return { result, fromCache: null };
          };

          let loaded: LoadedResult;
          // A capability built without a request context cannot be told apart from others, so it is not joined
          if (configuration.cache && typeof this.context === 'object' && this.context !== null) {
            let inRequest = running.get(this.context);
            if (!inRequest) {
              inRequest = new Map();
              running.set(this.context, inRequest);
            }

            const sameCall = inRequest.get(cacheKey);
            if (sameCall) {
              const shared = await sameCall;
              const copy = copyOf(shared.result);
              if (copy) {
                loaded = { result: copy.value, fromCache: shared.fromCache };
                cacheStatus = 'shared';
              } else {
                // A result that cannot be copied is not shared, the call asks on its own
                loaded = await load();
              }
            } else {
              const own = load();
              inRequest.set(cacheKey, own);
              try {
                loaded = await own;
              } finally {
                inRequest.delete(cacheKey);
              }
            }
          } else {
            loaded = await load();
          }
          const { result, fromCache } = loaded;
          if (fromCache && cacheStatus === 'miss') {
            cacheStatus = 'hit';
          }

          // TODO: Update the below after fixing the method signature.
          // That is, making the decorator only applicable to methods with
          // a signature returning a result.
          const validatedResult = validateOutput(
            result as any,
            configuration.outputSchema
          );

          if (validatedResult.success) {
            validatedResult.meta.cache.hit = !!fromCache;
            validatedResult.meta.cache.key = cacheKey;
          }

          return validatedResult;
        } catch (err) {
          status = 'error';
          // Without tracing, the active span is not this call's own.
          if (telemetry.tracing) {
            trace
              .getActiveSpan()
              ?.setStatus({
                code: SpanStatusCode.ERROR,
                message: errorToString(err),
              });
          }

          // TODO: Decide if we want to redact the error message, since the client should never rely
          // on the internals. On the other hand, it is REALLY convenient to have it during development...
          const result = error<GenericError>({
            type: 'Generic',
            message: errorToString(err),
          });

          return result;
        } finally {
          if (telemetry.metrics) {
            const duration = performance.now() - startTime;
            const finalAttributes = {
              ...attributes,
              'labels.status': status,
              'labels.cache_status': cacheStatus,
            };
            meter.requestInProgress.add(-1, finalAttributes);
            meter.requests.add(1, finalAttributes);
            meter.requestDuration.record(duration, finalAttributes);
          }
        }
      };

      return telemetry.tracing ? traceSpan(scope, run) : run();
    };

    (descriptor.value as ReactionaryEntrypointMethod)[
      REACTIONARY_ENTRYPOINT_METADATA
    ] = {
      methodName: propertyKey.toString(),
      inputSchema: configuration.inputSchema,
      outputSchema: configuration.outputSchema,
      title: configuration.title,
      description: configuration.description,
      cache: configuration.cache,
      localeDependentCaching: configuration.localeDependentCaching,
      currencyDependentCaching: configuration.currencyDependentCaching,
      cacheTimeToLiveInSeconds: configuration.cacheTimeToLiveInSeconds,
    };

    return descriptor;
  };
}

/**
 * The names of the operations on a capability — its async, `Result`-returning
 * methods — which are the only members `@Reactionary` is meant for.
 */
export type ReactionaryOperationName<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => Promise<Result<unknown>>
    ? K
    : never;
}[keyof T] &
  string;

/**
 * Applies `@Reactionary` to a method without decorator syntax, for consumers
 * that don't enable `experimentalDecorators`.
 *
 * `@Reactionary` wraps the concrete method it is declared on, so a subclass
 * overriding a decorated operation silently loses tracing, metrics, input /
 * output validation, caching and the conversion of thrown errors into a
 * `Generic` error result. Call this once after the subclass declaration to
 * restore them on the override:
 *
 * ```ts
 * class MyProductCapability extends MagentoProductCapability {
 *   public override async getById(payload: ProductQueryById) { ... }
 * }
 * applyReactionary(MyProductCapability, 'getById', {
 *   inputSchema: ProductQueryByIdSchema,
 *   outputSchema: MyProductSchema,
 * });
 * ```
 *
 * It must be applied on the class that declares the override: if the method
 * is only inherited by `capabilityClass`, an error is thrown.
 */
export function applyReactionary<T extends BaseCapability>(
  capabilityClass: { prototype: T },
  methodName: ReactionaryOperationName<T>,
  options: Partial<ReactionaryDecoratorOptions>
): void {
  const target = capabilityClass.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(target, methodName);
  if (!descriptor) {
    throw new Error(
      `applyReactionary: "${methodName}" is not declared on ${target.constructor.name} itself.`
    );
  }
  Object.defineProperty(
    target,
    methodName,
    Reactionary(options)(target, methodName, descriptor)
  );
}

/**
 * Utility function to handle input validation.
 */
export function validateInput<T>(
  input: T,
  schema: z.ZodType | undefined
): Result<T> {
  if (!schema) {
    return success(input);
  }

  let validated: Result<T> = success(input);
  const parse = schema.safeParse(input);

  if (!parse.success) {
    validated = error<InvalidInputError>({
      type: 'InvalidInput',
      error: JSON.stringify(z.flattenError(parse.error)),
    });
  }

  return validated;
}

/**
 * Utility function to handle output validation.
 */
export function validateOutput(
  output: Result<unknown>,
  schema: z.ZodType | undefined
): Result<unknown> {
  if (!schema) {
    return output;
  }

  let validated = output;
  if (output.success) {
    const parse = schema.safeParse(output.value);

    if (!parse.success) {
      validated = error<InvalidOutputError>({
        type: 'InvalidOutput',
        error: JSON.stringify(z.flattenError(parse.error)),
      });
    }
  }

  return validated;
}

/**
 * Utility function to wrap entry / exit into decorated functions in a
 * traced span for OTEL handling.
 */
export async function traceSpan<T>(
  name: string,
  fn: () => Promise<T> | T
): Promise<T> {
  const tracer: Tracer = getTracer();

  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await fn();
    } catch (err: unknown) {
      if (err instanceof Error) {
        span.recordException(err);
        span.setStatus({ code: 2, message: err.message });
      } else {
        span.recordException({ message: String(err) });
        span.setStatus({ code: 2, message: String(err) });
      }

      // TODO: Instead of re-throwing here, we might actually want to return a distinct error type
      // but I am unsure if that is really a task for the decorator (outside of input / output parsing)
      // it could perhaps always handle an unknown exception as a generic error type, for consolidation
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Utility function for converting a caught error to a plain
 * string for reporting back.
 */
export function errorToString(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
