import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type TextMapGetter,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

export const OTEL_ENABLED = process.env.OTEL_ENABLED === "1";

const headerGetter: TextMapGetter<Record<string, string | string[] | undefined>> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    const val = carrier[key] ?? carrier[key.toLowerCase()];
    return Array.isArray(val) ? val[0] : val;
  },
};

let initialized = false;
let provider: TracerProvider | null = null;

export function ensureTelemetry(): void {
  if (!OTEL_ENABLED || initialized) {
    return;
  }
  initialized = true;

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const processors: SpanProcessor[] = [];
  if (endpoint) {
    const url = `${endpoint.replace(/\/+$/, "")}/v1/traces`;
    const exporter = new OTLPTraceExporter({
      url,
      timeoutMillis: 2000,
    });
    processors.push(
      new BatchSpanProcessor({
        exporter,
        scheduledDelayMillis: 50,
        maxQueueSize: 8192,
        maxExportBatchSize: 512,
        exportTimeoutMillis: 2000,
      }),
    );
  }

  provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.SERVICE_NAME || "wave3-s10-encore",
    }),
    spanProcessors: processors,
  });
  trace.setGlobalTracerProvider(provider);
}

export async function shutdownTelemetry(): Promise<void> {
  if (!provider) return;
  await provider.forceFlush().catch(() => {});
  await provider.shutdown().catch(() => {});
}

function extractParentContext(
  headers: Record<string, string | string[] | undefined> | undefined,
): Context {
  ensureTelemetry();
  if (!headers) return context.active();
  const normalized: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  return propagation.extract(context.active(), normalized, headerGetter);
}

export async function withServerSpan<T>(
  spanName: string,
  headers: Record<string, string | string[] | undefined> | undefined,
  attributes: Attributes,
  fn: (span: Span | null) => T | Promise<T>,
): Promise<T> {
  if (!OTEL_ENABLED) {
    return await fn(null);
  }
  ensureTelemetry();
  const tracer = trace.getTracer("wave3-s10-encore", "1.0.0");
  const parentCtx = extractParentContext(headers);
  return await context.with(parentCtx, async () => {
    const span = tracer.startSpan(spanName, {
      kind: SpanKind.SERVER,
      attributes,
    });
    const activeCtx = trace.setSpan(parentCtx, span);
    try {
      const result = await context.with(activeCtx, () => fn(span));
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}
