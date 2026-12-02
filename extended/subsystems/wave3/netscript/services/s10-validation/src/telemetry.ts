import { context, metrics, SpanKind, SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { getParentContextFromHeaders } from '@netscript/telemetry/context';
import { createOtelSdkProvider, type SdkBinding, type SdkLoader } from '@netscript/telemetry/otel';

export interface S10TelemetryController {
  readonly enabled: boolean;
  runValidationSpan<T>(
    headers: Headers,
    requestId: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T>;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

function createSdkBindingWithTracer(
  onTracerReady: (tracer: Tracer) => void,
): SdkLoader {
  return (options): Promise<SdkBinding> => {
    const endpoint = (options.endpoint ?? 'http://localhost:4318').replace(/\/$/, '');
    const attrs: Record<string, string> = {
      ...options.resourceAttributes,
      'service.name': options.serviceName ?? 'wave3-s10-netscript',
    };
    if (options.serviceVersion) {
      attrs['service.version'] = options.serviceVersion;
    }
    const resource = resourceFromAttributes(attrs);

    const traceExporter = new OTLPTraceExporter({ url: `${endpoint}/v1/traces` });
    const spanProcessor = new BatchSpanProcessor(traceExporter, {
      scheduledDelayMillis: 100,
    });
    const tracerProvider = new NodeTracerProvider({
      resource,
      spanProcessors: [spanProcessor],
    });
    onTracerReady(tracerProvider.getTracer('wave3-s10-validation', '1.0.0') as unknown as Tracer);

    const metricExporter = new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` });
    const metricReader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 5000,
    });
    const meterProvider = new MeterProvider({
      resource,
      readers: [metricReader],
    });
    metrics.setGlobalMeterProvider(meterProvider);

    return Promise.resolve({
      tracerProvider: {
        register: () => tracerProvider.register(),
        forceFlush: () => tracerProvider.forceFlush(),
        shutdown: () => tracerProvider.shutdown(),
      },
      meterProvider: {
        forceFlush: () => meterProvider.forceFlush(),
        shutdown: () => meterProvider.shutdown(),
      },
    });
  };
}

export async function initS10Telemetry(options: {
  readonly enabled: boolean;
  readonly endpoint?: string;
  readonly serviceName: string;
}): Promise<S10TelemetryController> {
  if (!options.enabled) {
    return {
      enabled: false,
      runValidationSpan(_headers, _requestId, fn) {
        return fn();
      },
      async forceFlush() {},
      async shutdown() {},
    };
  }

  let activeTracer: Tracer | undefined;
  const provider = createOtelSdkProvider(
    {
      endpoint: options.endpoint ?? 'http://otel-collector:4318',
      serviceName: options.serviceName,
      serviceVersion: '1.0.0',
    },
    createSdkBindingWithTracer((tracer) => {
      activeTracer = tracer;
    }),
  );
  await provider.register();
  if (!activeTracer) {
    throw new Error('Failed to initialize NodeTracerProvider tracer');
  }
  const tracer = activeTracer;

  return {
    enabled: true,
    async runValidationSpan(headers, requestId, fn) {
      const traceparent = headers.get('traceparent');
      const tracestate = headers.get('tracestate');
      const parentCtx = traceparent
        ? (getParentContextFromHeaders({
          traceparent,
          ...(tracestate ? { tracestate } : {}),
        }) ?? context.active())
        : context.active();
      return await tracer.startActiveSpan(
        'POST /echo/validate',
        {
          kind: SpanKind.SERVER,
          attributes: {
            'service.name': options.serviceName,
            ...(requestId ? { 'echo.request_id': requestId } : {}),
          },
        },
        parentCtx,
        async (span) => {
          try {
            const result = await fn();
            span.setStatus({ code: SpanStatusCode.OK });
            return result;
          } catch (err) {
            span.recordException(err instanceof Error ? err : String(err));
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw err;
          } finally {
            span.end();
          }
        },
      );
    },
    async forceFlush() {
      await provider.forceFlush();
    },
    async shutdown() {
      await provider.shutdown();
    },
  };
}
