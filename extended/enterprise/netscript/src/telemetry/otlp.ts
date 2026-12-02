/**
 * Batched OTLP HTTP/JSON trace exporter + W3C `traceparent` propagation built on
 * `@netscript/telemetry` primitives so tracing behaves identically under both
 * `deno run` and `deno compile` binaries.
 *
 * @module
 */

import { formatTraceparent, parseTraceparent } from '@netscript/telemetry/context';

export interface ActiveTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
  readonly tracestate?: string;
}

interface OtlpKeyValue {
  readonly key: string;
  readonly value: { readonly stringValue: string } | { readonly intValue: string } | {
    readonly boolValue: boolean;
  };
}

interface PendingOtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpKeyValue[];
  readonly status: { readonly code: number; readonly message?: string };
}

const MAX_PENDING_SPANS = 4096;
const FLUSH_BATCH_SIZE = 128;
const FLUSH_INTERVAL_MS = 50;

const epochOriginMs = Date.now();
const perfOriginMs = performance.now();

function currentUnixNano(): bigint {
  const elapsedMs = performance.now() - perfOriginMs;
  const elapsedNs = BigInt(Math.max(0, Math.round(elapsedMs * 1_000_000)));
  return BigInt(epochOriginMs) * 1_000_000n + elapsedNs;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

function toOtlpAttributes(
  attrs?: Readonly<Record<string, string | number | boolean | undefined>>,
): OtlpKeyValue[] {
  if (!attrs) return [];
  const out: OtlpKeyValue[] = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) continue;
    if (typeof val === 'string') {
      out.push({ key, value: { stringValue: val } });
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out.push({ key, value: { intValue: String(Math.trunc(val)) } });
    } else if (typeof val === 'boolean') {
      out.push({ key, value: { boolValue: val } });
    }
  }
  return out;
}

export class OtlpTraceRecorder {
  readonly #endpointUrl: string | null;
  readonly #serviceName: string;
  #pending: PendingOtlpSpan[] = [];
  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlightFlush: Promise<void> | null = null;
  #closed = false;
  #droppedSpans = 0;

  get droppedSpans(): number {
    return this.#droppedSpans;
  }

  constructor(endpoint: string | null, serviceName: string) {
    this.#serviceName = serviceName;
    if (endpoint && endpoint.trim().length > 0) {
      const base = endpoint.trim().replace(/\/+$/, '');
      this.#endpointUrl = base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
      this.#timer = setInterval(() => {
        if (this.#pending.length > 0) {
          void this.flush();
        }
      }, FLUSH_INTERVAL_MS);
      Deno.unrefTimer(this.#timer);
    } else {
      this.#endpointUrl = null;
    }
  }

  extractOrStart(
    incomingTraceparent?: string | null,
    incomingTracestate?: string | null,
  ): { readonly traceId: string; readonly parentSpanId?: string; readonly tracestate?: string } {
    if (incomingTraceparent) {
      const parsed = parseTraceparent(incomingTraceparent.trim());
      if (parsed) {
        return {
          traceId: parsed.traceId,
          parentSpanId: parsed.parentId,
          ...(incomingTracestate ? { tracestate: incomingTracestate } : {}),
        };
      }
    }
    return {
      traceId: randomHex(16),
      ...(incomingTracestate ? { tracestate: incomingTracestate } : {}),
    };
  }

  startChild(
    parent?: {
      readonly traceparent?: string | null;
      readonly tracestate?: string | null;
      readonly traceId?: string;
      readonly spanId?: string;
    },
  ): {
    readonly context: ActiveTraceContext;
    readonly parentSpanId?: string;
    readonly startNs: bigint;
  } {
    const startNs = currentUnixNano();
    const spanId = randomHex(8);

    let traceId: string;
    let parentSpanId: string | undefined;
    let tracestate: string | undefined;

    if (parent?.traceId && parent?.spanId) {
      traceId = parent.traceId;
      parentSpanId = parent.spanId;
      tracestate = parent.tracestate ?? undefined;
    } else {
      const extracted = this.extractOrStart(parent?.traceparent, parent?.tracestate);
      traceId = extracted.traceId;
      parentSpanId = extracted.parentSpanId;
      tracestate = extracted.tracestate;
    }

    const traceparent = formatTraceparent({
      traceId,
      spanId,
      traceFlags: 1,
    });

    return {
      context: {
        traceId,
        spanId,
        traceparent,
        ...(tracestate ? { tracestate } : {}),
      },
      parentSpanId,
      startNs,
    };
  }

  recordSpan(span: {
    readonly context: ActiveTraceContext;
    readonly parentSpanId?: string;
    readonly name: string;
    readonly kind: 1 | 2 | 3 | 4 | 5;
    readonly startNs: bigint;
    readonly endNs?: bigint;
    readonly attributes?: Readonly<Record<string, string | number | boolean | undefined>>;
    readonly errorMessage?: string;
  }): void {
    if (this.#closed || !this.#endpointUrl) return;
    const rawEndNs = span.endNs ?? currentUnixNano();
    const endNs = rawEndNs > span.startNs ? rawEndNs : span.startNs + 1_000n;

    if (this.#pending.length >= MAX_PENDING_SPANS) {
      // Bound memory under extreme SLO load by dropping oldest unexported spans.
      const dropped = this.#pending.splice(0, FLUSH_BATCH_SIZE);
      this.#droppedSpans += dropped.length;
      console.warn(
        `[otlp:${this.#serviceName}] queue full; dropped ${dropped.length} spans (total=${this.#droppedSpans})`,
      );
    }

    this.#pending.push({
      traceId: span.context.traceId,
      spanId: span.context.spanId,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      name: span.name,
      kind: span.kind,
      startTimeUnixNano: span.startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: toOtlpAttributes({
        'service.name': this.#serviceName,
        ...span.attributes,
      }),
      status: span.errorMessage ? { code: 2, message: span.errorMessage } : { code: 1 },
    });

    if (this.#pending.length >= FLUSH_BATCH_SIZE) {
      void this.flush();
    }
  }

  async withSpan<T>(
    options: {
      readonly name: string;
      readonly kind: 1 | 2 | 3 | 4 | 5;
      readonly parent?: {
        readonly traceparent?: string | null;
        readonly tracestate?: string | null;
        readonly traceId?: string;
        readonly spanId?: string;
      };
      readonly attributes?: Readonly<Record<string, string | number | boolean | undefined>>;
    },
    fn: (ctx: ActiveTraceContext) => Promise<T>,
  ): Promise<T> {
    const started = this.startChild(options.parent);
    try {
      const result = await fn(started.context);
      this.recordSpan({
        context: started.context,
        parentSpanId: started.parentSpanId,
        name: options.name,
        kind: options.kind,
        startNs: started.startNs,
        attributes: options.attributes,
      });
      return result;
    } catch (error) {
      this.recordSpan({
        context: started.context,
        parentSpanId: started.parentSpanId,
        name: options.name,
        kind: options.kind,
        startNs: started.startNs,
        attributes: options.attributes,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async flush(): Promise<void> {
    if (!this.#endpointUrl || this.#pending.length === 0) return;
    if (this.#inFlightFlush) {
      await this.#inFlightFlush;
      if (this.#pending.length === 0) return;
    }

    const runFlush = async () => {
      while (this.#pending.length > 0) {
        const batch = this.#pending.splice(0, FLUSH_BATCH_SIZE);
        const payload = {
          resourceSpans: [
            {
              resource: {
                attributes: toOtlpAttributes({ 'service.name': this.#serviceName }),
              },
              scopeSpans: [
                {
                  scope: { name: '@netscript/telemetry', version: '0.0.10' },
                  spans: batch,
                },
              ],
            },
          ],
        };
        try {
          const resp = await fetch(this.#endpointUrl!, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(2_000),
          });
          await resp.body?.cancel();
          if (!resp.ok) {
            this.#droppedSpans += batch.length;
            console.warn(
              `[otlp:${this.#serviceName}] export HTTP ${resp.status}; dropped ${batch.length} spans (total=${this.#droppedSpans})`,
            );
          }
        } catch (err) {
          this.#droppedSpans += batch.length;
          console.warn(
            `[otlp:${this.#serviceName}] export failed; dropped ${batch.length} spans (total=${this.#droppedSpans}):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    };

    this.#inFlightFlush = runFlush().finally(() => {
      this.#inFlightFlush = null;
    });
    await this.#inFlightFlush;
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.flush();
  }
}
