import type {
  Attributes,
  Counter,
  Gauge,
  Histogram,
  Meter,
  Observable,
  UpDownCounter,
} from '@opentelemetry/api';
import { createNoopMeter, diag, metrics } from '@opentelemetry/api';

const METRICS_NAME = '@reactionary';
const TRACER_VERSION = '0.0.1';

/*
 * A synchronous OpenTelemetry instrument reads the clock (`Date.now()`) on
 * every record once an SDK is registered. Next.js rejects reading the clock
 * while it prerenders a page, and capabilities and caches are called during
 * prerendering. So the instruments below only hold what a call records, and
 * write it into the same synchronous instruments when the SDK collects: from
 * the callback of an internal observable instrument, which the SDK runs on its
 * own collection cycle, outside any request, and before it reads the
 * synchronous instruments of that collection.
 */

function attributesKey(attributes: Attributes): string {
  return JSON.stringify(
    Object.keys(attributes)
      .sort()
      .map((key) => [key, attributes[key]]),
  );
}

/**
 * The internal observable instrument whose callback writes what is held. It
 * observes nothing, so it exports no data.
 */
function createFlushHook(meter: Meter): Observable {
  return meter.createObservableGauge('reactionary_metrics_flush', {
    description:
      'Internal, has no values: writes the held provider and cache metrics when the SDK collects',
  });
}

/**
 * A counter or up-down counter that sums what is added, one sum per attribute
 * set, and adds the sums to `target` when the SDK collects.
 */
export class DeferredSum implements Counter, UpDownCounter {
  protected pending = new Map<string, { attributes: Attributes; value: number }>();

  constructor(
    protected readonly target: Counter | UpDownCounter,
    flushOn: Observable,
  ) {
    flushOn.addCallback(() => this.flush());
  }

  add(value: number, attributes: Attributes = {}): void {
    const key = attributesKey(attributes);
    const entry = this.pending.get(key);
    if (entry) {
      entry.value += value;
    } else {
      this.pending.set(key, { attributes, value });
    }
  }

  protected flush(): void {
    const pending = this.pending;
    this.pending = new Map();
    for (const { attributes, value } of pending.values()) {
      this.target.add(value, attributes);
    }
  }
}

/**
 * A gauge that keeps the last value recorded, one per attribute set, and
 * records it in `target` when the SDK collects.
 */
export class DeferredGauge implements Gauge {
  protected pending = new Map<string, { attributes: Attributes; value: number }>();

  constructor(
    protected readonly target: Gauge,
    flushOn: Observable,
  ) {
    flushOn.addCallback(() => this.flush());
  }

  record(value: number, attributes: Attributes = {}): void {
    this.pending.set(attributesKey(attributes), { attributes, value });
  }

  protected flush(): void {
    const pending = this.pending;
    this.pending = new Map();
    for (const { attributes, value } of pending.values()) {
      this.target.record(value, attributes);
    }
  }
}

/**
 * A histogram that holds the values recorded and records them in `target`
 * when the SDK collects. At most `maxPending` values are held per collection
 * interval, so a provider that never collects cannot grow it without bound;
 * values past that are dropped, with one warning per interval.
 */
export class DeferredHistogram implements Histogram {
  protected pending = new Map<string, { attributes: Attributes; values: number[] }>();
  protected pendingCount = 0;
  protected warnedOfDrops = false;

  constructor(
    protected readonly target: Histogram,
    flushOn: Observable,
    protected readonly maxPending = 100_000,
  ) {
    flushOn.addCallback(() => this.flush());
  }

  record(value: number, attributes: Attributes = {}): void {
    if (this.pendingCount >= this.maxPending) {
      if (!this.warnedOfDrops) {
        this.warnedOfDrops = true;
        diag.warn(
          `@reactionary: more than ${this.maxPending} durations since the last metrics collection; the rest of this interval's are dropped`,
        );
      }
      return;
    }
    const key = attributesKey(attributes);
    const entry = this.pending.get(key);
    if (entry) {
      entry.values.push(value);
    } else {
      this.pending.set(key, { attributes, values: [value] });
    }
    this.pendingCount++;
  }

  protected flush(): void {
    const pending = this.pending;
    this.pending = new Map();
    this.pendingCount = 0;
    this.warnedOfDrops = false;
    for (const { attributes, values } of pending.values()) {
      for (const value of values) {
        this.target.record(value, attributes);
      }
    }
  }
}

export interface ReactionaryCacheMetrics {
  items: Gauge;
  hits: Counter;
  misses: Counter;
}

let globalCacheMetrics: ReactionaryCacheMetrics | null = null;
export function getReactionaryCacheMeter(): ReactionaryCacheMetrics {
  if (!globalCacheMetrics) {
    const meter = metrics.getMeter(METRICS_NAME, TRACER_VERSION);
    const cacheMetrics: ReactionaryCacheMetrics = {
      items: meter.createGauge('reactionary_cache_items', {
        description: 'Tracks the number of items in the cache',
      }),
      hits: meter.createCounter('reactionary_cache_hits', {
        description: 'Counts the number of cache hits',
      }),
      misses: meter.createCounter('reactionary_cache_misses', {
        description: 'Counts the number of cache misses',
      }),
    };
    // Nothing collects from the API's no-op meter (no MeterProvider is
    // registered), and its instruments never read the clock.
    if (meter === createNoopMeter()) {
      globalCacheMetrics = cacheMetrics;
    } else {
      const flushOn = createFlushHook(meter);
      globalCacheMetrics = {
        items: new DeferredGauge(cacheMetrics.items, flushOn),
        hits: new DeferredSum(cacheMetrics.hits, flushOn),
        misses: new DeferredSum(cacheMetrics.misses, flushOn),
      };
    }
  }
  return globalCacheMetrics;
}


export interface ReactionaryMetrics {
  requests: Counter;
  requestDuration: Histogram;
  requestInProgress: UpDownCounter;
}

let globalMetrics: ReactionaryMetrics | null = null;

export function getReactionaryMeter(): ReactionaryMetrics {
  if (!globalMetrics) {
    const meter = metrics.getMeter(METRICS_NAME, TRACER_VERSION);
    const providerMetrics: ReactionaryMetrics = {
      requests: meter.createCounter('reactionary_provider_requests', {
        description:
          'Counts the number of requests made to provider queries and mutations',
      }),
      requestDuration: meter.createHistogram(
        'reactionary_provider_request_duration',
        {
          description:
            'Records the duration of provider query and mutation requests',
          unit: 'ms',
        }
      ),
      requestInProgress: meter.createUpDownCounter(
        'reactionary_provider_requests_in_progress',
        {
          description:
            'Tracks the number of in-progress requests to provider queries and mutations',
        }
      ),
    };
    // Nothing collects from the API's no-op meter (no MeterProvider is
    // registered), and its instruments never read the clock.
    if (meter === createNoopMeter()) {
      globalMetrics = providerMetrics;
    } else {
      const flushOn = createFlushHook(meter);
      globalMetrics = {
        requests: new DeferredSum(providerMetrics.requests, flushOn),
        requestDuration: new DeferredHistogram(
          providerMetrics.requestDuration,
          flushOn
        ),
        requestInProgress: new DeferredSum(
          providerMetrics.requestInProgress,
          flushOn
        ),
      };
    }
  }
  return globalMetrics;
}
