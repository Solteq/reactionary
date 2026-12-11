import { afterEach, assert, beforeAll, describe, expect, it } from 'vitest';
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  DataPointType,
  MeterProvider,
  MetricReader,
  type MetricData,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import * as z from 'zod';
import { BaseCapability } from '../capabilities/base.capability.js';
import { Reactionary } from '../decorators/reactionary.decorator.js';
import { NoOpCache } from '../cache/noop-cache.js';
import { MemoryCache } from '../cache/memory-cache.js';
import type { Cache } from '../cache/cache.interface.js';
import { createInitialRequestContext } from '../initialization.js';
import { setClientTelemetry, telemetryFor } from '../metrics/telemetry.js';
import { success, type Result } from '../schemas/result.js';
import type { RequestContext } from '../schemas/session.schema.js';

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {
    return;
  }

  protected override async onShutdown(): Promise<void> {
    return;
  }
}

// Registered before the capability below is decorated, since the decorator
// takes its instruments from the global meter provider when it is applied.
// ClientBuilder is imported lazily for the same reason: it loads decorated
// capabilities.
const reader = new TestMetricReader();
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));

const spans = new InMemorySpanExporter();
const tracerProvider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spans)],
});

class TelemetryCapability extends BaseCapability {
  constructor(cache: Cache, context: RequestContext) {
    super(cache, context);
  }

  @Reactionary({
    inputSchema: z.undefined(),
    outputSchema: z.string(),
    cache: true,
  })
  public async succeed(): Promise<Result<string>> {
    return success('value');
  }

  @Reactionary({
    inputSchema: z.undefined(),
    outputSchema: z.string(),
  })
  public async fail(): Promise<Result<string>> {
    throw new Error('provider failed');
  }

  protected getResourceName(): string {
    return 'TelemetryCapability';
  }
}

async function collect(): Promise<MetricData[]> {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);

  return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
}

async function total(name: string): Promise<number> {
  const metric = (await collect()).find((m) => m.descriptor.name === name);

  if (!metric) {
    return 0;
  }

  assert(metric.dataPointType === DataPointType.SUM);

  return metric.dataPoints.reduce((sum, point) => sum + point.value, 0);
}

function contextWith(telemetry?: { metrics?: boolean; tracing?: boolean }): RequestContext {
  const context = createInitialRequestContext();

  if (telemetry) {
    setClientTelemetry(context, telemetry);
  }

  return context;
}

describe('Client telemetry', () => {
  beforeAll(() => {
    tracerProvider.register();
  });

  afterEach(() => {
    spans.reset();
  });

  it('is on by default', () => {
    expect(telemetryFor(createInitialRequestContext())).toEqual({
      metrics: true,
      tracing: true,
    });
  });

  it('is set on the context of a client by withTelemetry', async () => {
    const { ClientBuilder } = await import('../client/client-builder.js');
    const context = createInitialRequestContext();

    new ClientBuilder(context)
      .withTelemetry({ metrics: false })
      .withTelemetry({ tracing: false })
      .build();

    expect(telemetryFor(context)).toEqual({ metrics: false, tracing: false });
  });

  it('takes the setting of the client built last on a shared context', async () => {
    const { ClientBuilder } = await import('../client/client-builder.js');
    const context = createInitialRequestContext();

    new ClientBuilder(context).withTelemetry({ tracing: false }).build();
    new ClientBuilder(context).withTelemetry({ metrics: false }).build();
    expect(telemetryFor(context)).toEqual({ metrics: false, tracing: true });

    new ClientBuilder(context).build();
    expect(telemetryFor(context)).toEqual({ metrics: true, tracing: true });
  });

  it('returns an error, not a rejection, from a method called without its capability', async () => {
    const capability = new TelemetryCapability(new NoOpCache(), contextWith());
    const unbound = capability.succeed;

    const result = await unbound();

    expect(result.success).toBe(false);
  });

  it('lets a capability override the telemetry of its client', async () => {
    class UntracedCapability extends TelemetryCapability {
      protected override getTelemetry() {
        return { metrics: true, tracing: false };
      }
    }

    await new UntracedCapability(new NoOpCache(), contextWith()).succeed();

    expect(spans.getFinishedSpans()).toEqual([]);
  });

  it('records the provider metrics only for the client that has them on', async () => {
    const enabled = new TelemetryCapability(new NoOpCache(), contextWith());
    const disabled = new TelemetryCapability(
      new NoOpCache(),
      contextWith({ metrics: false }),
    );
    const before = await total('reactionary_provider_requests');

    await disabled.succeed();
    expect(await total('reactionary_provider_requests')).toBe(before);

    await enabled.succeed();
    expect(await total('reactionary_provider_requests')).toBe(before + 1);
  });

  it('starts a span only for the client that has tracing on', async () => {
    const enabled = new TelemetryCapability(new NoOpCache(), contextWith());
    const disabled = new TelemetryCapability(
      new NoOpCache(),
      contextWith({ tracing: false }),
    );

    await disabled.succeed();
    expect(spans.getFinishedSpans()).toEqual([]);

    await enabled.succeed();
    expect(spans.getFinishedSpans().map((span) => span.name)).toEqual([
      'TelemetryCapability.succeed',
    ]);
  });

  it('does not mark the span of the caller as failed when tracing is off', async () => {
    const disabled = new TelemetryCapability(
      new NoOpCache(),
      contextWith({ tracing: false }),
    );
    const tracer = trace.getTracer('caller');

    const result = await tracer.startActiveSpan('caller', async (span) => {
      const failed = await disabled.fail();
      span.end();
      return failed;
    });

    expect(result.success).toBe(false);
    const finished = spans.getFinishedSpans();
    expect(finished.map((span) => span.name)).toEqual(['caller']);
    expect(finished[0].status.code).toBe(SpanStatusCode.UNSET);
  });

  it('records no cache metrics for a cache created with metrics off', async () => {
    const context = contextWith({ metrics: false });
    const before = await total('reactionary_cache_misses');

    await new TelemetryCapability(new NoOpCache({ metrics: false }), context).succeed();
    await new TelemetryCapability(new MemoryCache({ metrics: false }), context).succeed();
    expect(await total('reactionary_cache_misses')).toBe(before);

    await new TelemetryCapability(new NoOpCache(), context).succeed();
    expect(await total('reactionary_cache_misses')).toBe(before + 1);
  });
});
