import type {
  Attributes,
  Counter,
  Gauge,
  Histogram,
  Observable,
  ObservableResult,
  UpDownCounter,
} from '@opentelemetry/api';
import { createNoopMeter, metrics } from '@opentelemetry/api';

const METRICS_NAME = '@reactionary';
const TRACER_VERSION = '0.0.1';

/*
 * A synchronous OpenTelemetry instrument reads the clock (`Date.now()`) on
 * every record once an SDK is registered. Next.js rejects reading the clock
 * while it prerenders a page, and capabilities and caches are called during
 * prerendering. So the instruments below only keep their values in memory,
 * and the SDK reads them through observable instruments on its own
 * collection cycle, which runs outside any request.
 */

function attributesKey(attributes: Attributes): string {
  return JSON.stringify(
    Object.keys(attributes)
      .sort()
      .map((key) => [key, attributes[key]]),
  );
}

/**
 * A counter or up-down counter whose running totals, one per attribute set,
 * are reported by the observable instrument it is given.
 */
export class ObservedSum implements Counter, UpDownCounter {
  protected totals = new Map<string, { attributes: Attributes; value: number }>();

  constructor(observable: Observable) {
    observable.addCallback((result) => this.observe(result));
  }

  add(value: number, attributes: Attributes = {}): void {
    const key = attributesKey(attributes);
    const total = this.totals.get(key);
    if (total) {
      total.value += value;
    } else {
      this.totals.set(key, { attributes, value });
    }
  }

  protected observe(result: ObservableResult): void {
    for (const { attributes, value } of this.totals.values()) {
      result.observe(value, attributes);
    }
  }
}

/**
 * A gauge whose last value, one per attribute set, is reported by the
 * observable gauge it is given.
 */
export class ObservedGauge implements Gauge {
  protected latest = new Map<string, { attributes: Attributes; value: number }>();

  constructor(observable: Observable) {
    observable.addCallback((result) => this.observe(result));
  }

  record(value: number, attributes: Attributes = {}): void {
    this.latest.set(attributesKey(attributes), { attributes, value });
  }

  protected observe(result: ObservableResult): void {
    for (const { attributes, value } of this.latest.values()) {
      result.observe(value, attributes);
    }
  }
}

/**
 * A histogram that holds its values until the SDK collects, and records them
 * then. OpenTelemetry has no observable histogram, so the values are written
 * from a callback of the observable instrument it is given: the SDK runs those
 * callbacks before it reads the histograms of the same collection. At most
 * `maxPending` values are held, so a provider that never collects cannot grow
 * it without bound.
 */
export class DeferredHistogram implements Histogram {
  protected pending = new Map<string, { attributes: Attributes; values: number[] }>();
  protected pendingCount = 0;

  constructor(
    protected readonly histogram: Histogram,
    flushOn: Observable,
    protected readonly maxPending = 100_000,
  ) {
    flushOn.addCallback(() => this.flush());
  }

  record(value: number, attributes: Attributes = {}): void {
    if (this.pendingCount >= this.maxPending) {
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
    for (const { attributes, values } of pending.values()) {
      for (const value of values) {
        this.histogram.record(value, attributes);
      }
    }
  }
}

export interface ReactionaryCacheMetrics {
  items: Gauge;
  hits: Counter;
  misses: Counter;
}

/**
 * The metrics are kept once per process, not once per module: a bundler can
 * load this module more than once (Next.js does, per layer). The SDK keeps one
 * observation per attribute set from the callbacks of same-named observable
 * instruments, so each copy reporting its own totals would hide the others'.
 */
const PROCESS_METRICS: unique symbol = Symbol.for(
  '@reactionary/core.metrics.v1'
);

interface ProcessMetrics {
  provider?: ReactionaryMetrics;
  cache?: ReactionaryCacheMetrics;
}

function processMetrics(): ProcessMetrics {
  // Adds one optional, symbol-keyed slot to the global object's type.
  const holder = globalThis as typeof globalThis & {
    [PROCESS_METRICS]?: ProcessMetrics;
  };
  holder[PROCESS_METRICS] ??= {};
  return holder[PROCESS_METRICS];
}

export function getReactionaryCacheMeter(): ReactionaryCacheMetrics {
  const shared = processMetrics();
  if (!shared.cache) {
    const meter = metrics.getMeter(METRICS_NAME, TRACER_VERSION);
    shared.cache = {
      items: new ObservedGauge(
        meter.createObservableGauge('reactionary_cache_items', {
          description: 'Tracks the number of items in the cache',
        })
      ),
      hits: new ObservedSum(
        meter.createObservableCounter('reactionary_cache_hits', {
          description: 'Counts the number of cache hits',
        })
      ),
      misses: new ObservedSum(
        meter.createObservableCounter('reactionary_cache_misses', {
          description: 'Counts the number of cache misses',
        })
      ),
    };
  }
  return shared.cache;
}


export interface ReactionaryMetrics {
  requests: Counter;
  requestDuration: Histogram;
  requestInProgress: UpDownCounter;
}

export function getReactionaryMeter(): ReactionaryMetrics {
  const shared = processMetrics();
  if (!shared.provider) {
    const meter = metrics.getMeter(METRICS_NAME, TRACER_VERSION);
    const requests = meter.createObservableCounter(
      'reactionary_provider_requests',
      {
        description:
          'Counts the number of requests made to provider queries and mutations',
      }
    );
    const requestDuration = meter.createHistogram(
      'reactionary_provider_request_duration',
      {
        description:
          'Records the duration of provider query and mutation requests',
        unit: 'ms',
      }
    );
    shared.provider = {
      requests: new ObservedSum(requests),
      // Nothing collects from the API's no-op meter (no MeterProvider is
      // registered), so held durations would never be recorded.
      requestDuration:
        meter === createNoopMeter()
          ? requestDuration
          : new DeferredHistogram(requestDuration, requests),
      requestInProgress: new ObservedSum(
        meter.createObservableUpDownCounter(
          'reactionary_provider_requests_in_progress',
          {
            description:
              'Tracks the number of in-progress requests to provider queries and mutations',
          }
        )
      ),
    };
  }
  return shared.provider;
}
