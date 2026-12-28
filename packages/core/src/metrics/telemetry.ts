import type { RequestContext } from '../schemas/session.schema.js';
import type {
  ReactionaryTelemetryOptions,
  ResolvedReactionaryTelemetry,
} from '../schemas/models/telemetry.model.js';

export const DEFAULT_REACTIONARY_TELEMETRY: Readonly<ResolvedReactionaryTelemetry> = {
  metrics: true,
  tracing: true,
};

/**
 * The telemetry of a client, by the request context it was built with. Every
 * capability of a client holds that same context object, so the setting
 * reaches capabilities that a factory creates internally too, without being
 * part of the context itself, which is a session that may be stored.
 */
const telemetryByContext = new WeakMap<RequestContext, ReactionaryTelemetryOptions>();

export function setClientTelemetry(
  context: RequestContext,
  options: ReactionaryTelemetryOptions,
): void {
  telemetryByContext.set(context, options);
}

/**
 * The telemetry of the client built with `context`, or the defaults for a
 * context no client was built with, or for no context at all.
 */
export function telemetryFor(context: RequestContext | undefined): ResolvedReactionaryTelemetry {
  const options = context ? telemetryByContext.get(context) : undefined;

  return {
    metrics: options?.metrics ?? DEFAULT_REACTIONARY_TELEMETRY.metrics,
    tracing: options?.tracing ?? DEFAULT_REACTIONARY_TELEMETRY.tracing,
  };
}
