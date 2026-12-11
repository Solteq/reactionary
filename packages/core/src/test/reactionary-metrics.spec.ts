import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { diag } from '@opentelemetry/api';
import * as z from 'zod';
import { AggregationTemporality, type DataPoint } from '@opentelemetry/sdk-metrics';
import type { Histogram } from '@opentelemetry/api';
import { BaseCapability } from '../capabilities/base.capability.js';
import { NoOpCache } from '../cache/noop-cache.js';
import { Reactionary } from '../decorators/reactionary.decorator.js';
import { createInitialRequestContext } from '../initialization.js';
import { DeferredHistogram } from '../metrics/metrics.js';
import { error, success, type Result } from '../schemas/result.js';
import type { GenericError } from '../schemas/index.js';

// The meters are created once, when the first capability is decorated, so a
// real MeterProvider has to be registered before any decorated module loads.
const { reader, lowMemoryReader } = await vi.hoisted(async () => {
  const { metrics } = await import('@opentelemetry/api');
  const {
    AggregationTemporality,
    InstrumentType,
    MeterProvider,
    MetricReader,
  } = await import('@opentelemetry/sdk-metrics');

  class TestReader extends MetricReader {
    protected async onForceFlush() {
      return;
    }
    protected async onShutdown() {
      return;
    }
  }

  const reader = new TestReader();
  // The OTLP exporters' `lowmemory` temporality preference: delta for
  // synchronous counters and histograms, cumulative for everything else.
  const lowMemoryReader = new TestReader({
    aggregationTemporalitySelector: (type) =>
      type === InstrumentType.COUNTER || type === InstrumentType.HISTOGRAM
        ? AggregationTemporality.DELTA
        : AggregationTemporality.CUMULATIVE,
  });
  metrics.setGlobalMeterProvider(
    new MeterProvider({ readers: [reader, lowMemoryReader] }),
  );
  return { reader, lowMemoryReader };
});

class MeteredCapability extends BaseCapability {
  @Reactionary({
    inputSchema: z.object({ fail: z.boolean() }),
    outputSchema: z.string(),
    cache: true,
  })
  public async run(query: { fail: boolean }): Promise<Result<string>> {
    if (query.fail) {
      return error<GenericError>({ type: 'Generic', message: 'failed' });
    }
    return success('ok');
  }

  public getResourceName(): string {
    return 'MeteredCapability';
  }
}

const scope = 'MeteredCapability.run';

/** One collection, read by metric name. */
async function collectAll(): Promise<(name: string) => DataPoint<unknown>[]> {
  const { resourceMetrics } = await reader.collect();
  const all = resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
  return (name) =>
    all.find((m) => m.descriptor.name === name)?.dataPoints ?? [];
}

async function collect(name: string): Promise<DataPoint<unknown>[]> {
  return (await collectAll())(name);
}

function histogramCount(points: DataPoint<unknown>[]): number {
  return points
    .filter((p) => p.attributes['labels.scope'] === scope)
    .reduce((sum, p) => {
      const value = p.value;
      return typeof value === 'object' && value !== null && 'count' in value
        ? sum + Number(value.count)
        : sum;
    }, 0);
}

function pointFor(points: DataPoint<unknown>[], attributes: object) {
  return points.find(
    (p) => JSON.stringify(p.attributes) === JSON.stringify(attributes),
  );
}

describe('Reactionary metrics with a real MeterProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a decorated call reads no Date.now() while it runs', async () => {
    const capability = new MeteredCapability(
      new NoOpCache(),
      createInitialRequestContext(),
    );
    const now = vi.spyOn(Date, 'now');

    await capability.run({ fail: false });
    // The cache write is not awaited by the decorator.
    await new Promise((resolve) => setImmediate(resolve));

    expect(now).not.toHaveBeenCalled();
  });

  it('reports requests, durations, in-progress and cache metrics when the SDK collects', async () => {
    const capability = new MeteredCapability(
      new NoOpCache(),
      createInitialRequestContext(),
    );
    const okAttributes = {
      'labels.scope': scope,
      'labels.status': 'ok',
      'labels.cache_status': 'miss',
    };
    // Earlier calls in this file were collected already, so only this
    // test's three calls show up as new durations.
    const first = await collectAll();
    const before = {
      ok: pointFor(first('reactionary_provider_requests'), okAttributes)?.value,
      misses: pointFor(first('reactionary_cache_misses'), {
        'labels.cache_type': 'noop',
      })?.value,
    };

    await capability.run({ fail: false });
    await capability.run({ fail: false });
    await capability.run({ fail: true });
    await new Promise((resolve) => setImmediate(resolve));

    // Requests and their durations arrive in the same collection.
    const second = await collectAll();
    const ok = pointFor(second('reactionary_provider_requests'), okAttributes);
    // A failure returned as a value is still a completed request.
    expect(Number(ok?.value) - Number(before.ok ?? 0)).toBe(3);
    expect(
      histogramCount(second('reactionary_provider_request_duration')) -
        histogramCount(first('reactionary_provider_request_duration')),
    ).toBe(3);

    const inProgress = (
      await collect('reactionary_provider_requests_in_progress')
    ).filter((p) => p.attributes['labels.scope'] === scope);
    expect(inProgress).toHaveLength(1);
    expect(inProgress[0].attributes).toEqual({ 'labels.scope': scope });
    expect(inProgress[0].value).toBe(0);

    const misses = pointFor(await collect('reactionary_cache_misses'), {
      'labels.cache_type': 'noop',
    });
    expect(Number(misses?.value) - Number(before.misses ?? 0)).toBe(3);

    const items = pointFor(await collect('reactionary_cache_items'), {
      'labels.cache_type': 'noop',
    });
    assert(items, 'Expected a reactionary_cache_items point');
    expect(items.value).toBe(0);
  });

  it('a DeferredHistogram holds at most maxPending values until it is flushed', () => {
    const recorded: number[] = [];
    const histogram: Histogram = {
      record: (value) => recorded.push(value),
    };
    let flush = () => undefined as unknown;
    const deferred = new DeferredHistogram(
      histogram,
      {
        addCallback: (callback) => {
          flush = () => callback({ observe: () => undefined });
        },
        removeCallback: () => undefined,
      },
      2,
    );

    deferred.record(1);
    deferred.record(2);
    deferred.record(3);
    expect(recorded).toEqual([]);

    flush();
    expect(recorded).toEqual([1, 2]);

    deferred.record(4);
    flush();
    expect(recorded).toEqual([1, 2, 4]);
  });

  it('a DeferredHistogram warns once per collection interval when it drops values', () => {
    const warn = vi.spyOn(diag, 'warn').mockImplementation(() => undefined);
    let flush = () => undefined as unknown;
    const deferred = new DeferredHistogram(
      { record: () => undefined },
      {
        addCallback: (callback) => {
          flush = () => callback({ observe: () => undefined });
        },
        removeCallback: () => undefined,
      },
      1,
    );

    deferred.record(1);
    expect(warn).not.toHaveBeenCalled();
    deferred.record(2);
    deferred.record(3);
    expect(warn).toHaveBeenCalledTimes(1);

    flush();
    deferred.record(4);
    deferred.record(5);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('two copies of the metrics module in one process add up', async () => {
    // A bundler can load the module more than once (Next.js does per layer).
    const attributes = { 'labels.cache_type': 'two-copies' };
    vi.resetModules();
    const first = await import('../metrics/metrics.js');
    vi.resetModules();
    const second = await import('../metrics/metrics.js');

    first.getReactionaryCacheMeter().misses.add(10, attributes);
    second.getReactionaryCacheMeter().misses.add(3, attributes);
    first.getReactionaryMeter().requests.add(2, attributes);
    second.getReactionaryMeter().requests.add(1, attributes);

    const read = await collectAll();
    expect(pointFor(read('reactionary_cache_misses'), attributes)?.value).toBe(13);
    expect(pointFor(read('reactionary_provider_requests'), attributes)?.value).toBe(3);
  });

  it('keeps the temporality a selector by instrument type gives each metric', async () => {
    const { resourceMetrics } = await lowMemoryReader.collect();
    const temporality = Object.fromEntries(
      resourceMetrics.scopeMetrics
        .flatMap((s) => s.metrics)
        .map((m) => [m.descriptor.name, m.aggregationTemporality]),
    );

    // As with synchronous instruments; observable counters would be cumulative.
    expect(temporality).toMatchObject({
      reactionary_provider_requests: AggregationTemporality.DELTA,
      reactionary_provider_request_duration: AggregationTemporality.DELTA,
      reactionary_provider_requests_in_progress:
        AggregationTemporality.CUMULATIVE,
      reactionary_cache_misses: AggregationTemporality.DELTA,
      reactionary_cache_items: AggregationTemporality.CUMULATIVE,
    });
  });
});
