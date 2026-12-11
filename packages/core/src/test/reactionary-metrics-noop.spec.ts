import { describe, expect, it, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';

describe('Reactionary metrics without a MeterProvider', () => {
  it('holds no durations, since nothing would ever collect them', async () => {
    metrics.disable();
    vi.resetModules();
    const { getReactionaryMeter, DeferredHistogram } = await import(
      '../metrics/metrics.js'
    );

    expect(getReactionaryMeter().requestDuration).not.toBeInstanceOf(
      DeferredHistogram,
    );
  });
});
