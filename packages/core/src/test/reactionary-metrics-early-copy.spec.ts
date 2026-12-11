import { describe, expect, it, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';

class TestReader extends MetricReader {
  protected async onForceFlush() {
    return;
  }
  protected async onShutdown() {
    return;
  }
}

describe('Reactionary metrics loaded before and after the MeterProvider', () => {
  it('a copy loaded after the provider records, even if an earlier copy did not', async () => {
    metrics.disable();
    vi.resetModules();
    const early = await import('../metrics/metrics.js');
    early.getReactionaryMeter().requests.add(1, { 'labels.scope': 'early' });

    const reader = new TestReader();
    metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
    vi.resetModules();
    const late = await import('../metrics/metrics.js');
    late.getReactionaryMeter().requests.add(1, { 'labels.scope': 'late' });

    const { resourceMetrics } = await reader.collect();
    const requests = resourceMetrics.scopeMetrics
      .flatMap((s) => s.metrics)
      .find((m) => m.descriptor.name === 'reactionary_provider_requests');
    expect(requests?.dataPoints.map((p) => p.attributes)).toEqual([
      { 'labels.scope': 'late' },
    ]);
    metrics.disable();
  });
});
