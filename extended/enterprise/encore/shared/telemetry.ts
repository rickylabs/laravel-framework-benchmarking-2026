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
  type TextMapSetter,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";

const headerGetter: TextMapGetter<Record<string, string | string[] | undefined>> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    const direct = carrier[key] ?? carrier[key.toLowerCase()];
    if (Array.isArray(direct)) {
      return direct[0];
    }
    return direct;
  },
};

const headerSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

function resolveServiceName(): string {
  if (process.env.SERVICE_NAME) {
    return process.env.SERVICE_NAME;
  }
  return process.env.ENCORE_ROLE === "bff" ? "feed-bff" : "chirps-service";
}

let initialized = false;
let provider: TracerProvider | null = null;

export function ensureTelemetry(): void {
  if (initialized) {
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
      [ATTR_SERVICE_NAME]: resolveServiceName(),
    }),
    spanProcessors: processors,
  });
  trace.setGlobalTracerProvider(provider);
}

export async function shutdownTelemetry(): Promise<void> {
  if (!provider) {
    return;
  }
  await provider.forceFlush().catch(() => {});
  await provider.shutdown().catch(() => {});
}

export function getTracer() {
  ensureTelemetry();
  return trace.getTracer("chirper-encore", "1.0.0");
}

export function extractParentContext(
  headers?: Record<string, string | string[] | undefined>,
): Context {
  ensureTelemetry();
  if (!headers) {
    return context.active();
  }
  const normalized: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  return propagation.extract(context.active(), normalized, headerGetter);
}

export function getActiveTraceId(): string {
  const span = trace.getSpan(context.active());
  return span?.spanContext().traceId ?? "00000000000000000000000000000000";
}

export function getActiveTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier, headerSetter);
  return carrier.traceparent;
}

export async function withServerSpan<T>(
  spanName: string,
  headers: Record<string, string | string[] | undefined> | undefined,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = getTracer();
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

export async function withClientSpan<T>(
  spanName: string,
  attributes: Attributes,
  fn: (traceHeaders: Record<string, string>, span: Span) => Promise<T>,
): Promise<T> {
  const tracer = getTracer();
  const parentCtx = context.active();
  const span = tracer.startSpan(spanName, {
    kind: SpanKind.CLIENT,
    attributes,
  });
  const activeCtx = trace.setSpan(parentCtx, span);
  const traceHeaders: Record<string, string> = {};
  propagation.inject(activeCtx, traceHeaders, headerSetter);
  try {
    const result = await context.with(activeCtx, () => fn(traceHeaders, span));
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
}

export async function withConsumerSpan<T>(
  spanName: string,
  traceparent: string | undefined,
  attributes: Attributes,
  fn: (traceId: string, span: Span) => Promise<T>,
): Promise<T> {
  const tracer = getTracer();
  const parentCtx = traceparent
    ? propagation.extract(context.active(), { traceparent }, headerGetter)
    : context.active();
  const span = tracer.startSpan(spanName, {
    kind: SpanKind.CONSUMER,
    attributes,
  }, parentCtx);
  const activeCtx = trace.setSpan(parentCtx, span);
  const traceId = span.spanContext().traceId;
  try {
    const result = await context.with(activeCtx, () => fn(traceId, span));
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
}
