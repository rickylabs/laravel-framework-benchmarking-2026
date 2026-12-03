import { Duration, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { OtlpSerialization, OtlpTracer } from 'effect/observability';

export interface TelemetryOptions {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function randomHex(bytesLen: number): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function resolveTraceContext(incomingHeader: string | undefined): {
  readonly traceparent: string;
  readonly traceId: string;
} {
  if (incomingHeader) {
    const trimmed = incomingHeader.trim();
    const match = TRACEPARENT_RE.exec(trimmed);
    if (match) {
      return { traceparent: trimmed, traceId: match[2].toLowerCase() };
    }
  }
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    traceId,
  };
}

/**
 * Builds Effect v4's native OtlpTracer layer when `OTEL_ENABLED=1`,
 * or `Layer.empty` when `OTEL_ENABLED=0` (triggering Effect HttpEffect's
 * zero-overhead `nativeTracer` fast path).
 */
export function buildEffectOtlpLayer(
  options: TelemetryOptions,
): Layer.Layer<never> {
  if (!options.enabled) {
    return Layer.empty;
  }

  const endpoint = options.endpoint.replace(/\/$/, '');
  return OtlpTracer.layer({
    url: `${endpoint}/v1/traces`,
    resource: {
      serviceName: options.serviceName,
      serviceVersion: '1.0.0',
    },
    exportInterval: Duration.millis(100),
    maxBatchSize: 256,
    shutdownTimeout: Duration.seconds(2),
  }).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  ) as Layer.Layer<never>;
}
