import * as z from 'zod';
import type { InferType } from '../../zod-utils.js';

export const ReactionaryTelemetryOptionsSchema = z.looseObject({
  metrics: z.boolean().optional().meta({ description: 'Whether the capabilities of the client record the provider request metrics. Defaults to true.' }),
  tracing: z.boolean().optional().meta({ description: 'Whether the capabilities of the client start a span for each call. Defaults to true.' }),
});

export const ResolvedReactionaryTelemetrySchema = z.looseObject({
  metrics: z.boolean().meta({ description: 'Whether the provider request metrics are recorded.' }),
  tracing: z.boolean().meta({ description: 'Whether a span is started for each call.' }),
});

export type ReactionaryTelemetryOptions = InferType<typeof ReactionaryTelemetryOptionsSchema>;
export type ResolvedReactionaryTelemetry = InferType<typeof ResolvedReactionaryTelemetrySchema>;
