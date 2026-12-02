import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import {
  type BurstResult,
  runHttpBurst,
  sleep,
} from "../../shared/harness-lib.ts";

export interface PayloadTierMetrics extends BurstResult {
  tier: "200b" | "10kb" | "100kb";
  payloadBytes: number;
  mbPerSec: number;
}

export interface S10PhaseMetrics {
  otelEnabled: boolean;
  validationRejectOk: boolean;
  tiers: Record<"200b" | "10kb" | "100kb", PayloadTierMetrics>;
  peakCpuPct: number;
  peakMemMiB: number;
}

export interface OtlpTaxTierDelta {
  rpsOff: number;
  rpsOn: number;
  throughputDeltaPct: number;
  p99OffMs: number;
  p99OnMs: number;
  p99DeltaMs: number;
  p99DeltaPct: number;
}

export interface S10S11Result {
  track: "s10";
  s10ValidationOff: S10PhaseMetrics;
  s11OtelOn: S10PhaseMetrics;
  s11OtelTax: {
    tiers: Record<"200b" | "10kb" | "100kb", OtlpTaxTierDelta>;
    memDeltaMiB: number;
    spansExported: number;
    matchedTracePrefixCount: number;
    otlpVerified: boolean;
  };
  passed: boolean;
}

export interface PhaseHandle {
  baseUrl: string;
  getAppMetrics: () => Promise<{ peakCpuPct: number; peakMemMiB: number }>;
  collectTraces?: () => Promise<string>;
}

export interface S10S11Options {
  concurrency?: number;
  durationMs?: number;
  runWithPhase: (
    otelEnabled: 0 | 1,
    fn: (handle: PhaseHandle) => Promise<void>,
  ) => Promise<void>;
}

const TRACE_PREFIX = "778899aabbccddeeff001122";

function normalizeTraceId(raw: string): string {
  const s = raw.trim();
  if (/^[0-9a-fA-F]{32}$/.test(s)) return s.toLowerCase();
  try {
    const bin = atob(s);
    if (bin.length === 16) {
      let hex = "";
      for (let i = 0; i < bin.length; i++) {
        hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
      }
      return hex;
    }
  } catch {
    // ignore
  }
  return s.toLowerCase();
}

function buildPayload(itemCount: number, textPadLen: number) {
  const text = "x".repeat(textPadLen);
  return {
    requestId: `req-${itemCount}-${textPadLen}`,
    author: { id: 1, username: "author1", verified: true },
    items: Array.from({ length: itemCount }, (_, idx) => ({
      id: idx + 1,
      text: `Chirp ${idx + 1} ${text}`,
      tags: ["bench", "s10"],
      metrics: { likes: idx + 5, reposts: idx % 7 },
      nested: {
        region: idx % 3 === 0 ? "eu" : idx % 3 === 1 ? "us" : "apac",
        flags: [true, idx % 2 === 0],
      },
    })),
  };
}

function createSizedPayloads(): Record<
  "200b" | "10kb" | "100kb",
  { json: string; bytes: number; expectedChecksum: number }
> {
  const specs: Array<["200b" | "10kb" | "100kb", number, number]> = [
    ["200b", 1, 20],
    ["10kb", 62, 42],
    ["100kb", 625, 42],
  ];
  const out = {} as Record<
    "200b" | "10kb" | "100kb",
    { json: string; bytes: number; expectedChecksum: number }
  >;
  const enc = new TextEncoder();
  for (const [tier, count, pad] of specs) {
    const obj = buildPayload(count, pad);
    const json = JSON.stringify(obj);
    const expectedChecksum = obj.items.reduce(
      (sum, x) => sum + x.id + x.metrics.likes,
      0,
    );
    out[tier] = {
      json,
      bytes: enc.encode(json).byteLength,
      expectedChecksum,
    };
  }
  return out;
}

function parseOtlpTraceStats(rawTracesJsonl: string) {
  const lines = rawTracesJsonl.split(/\r?\n/).filter((l) =>
    l.trim().length > 0
  );
  let spansExported = 0;
  let matchedTracePrefixCount = 0;
  for (const line of lines) {
    let doc: {
      resourceSpans?: Array<{
        scopeSpans?: Array<{
          spans?: Array<{ traceId?: string }>;
        }>;
      }>;
    };
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    for (const rs of doc.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const sp of ss.spans ?? []) {
          spansExported++;
          if (
            sp.traceId &&
            normalizeTraceId(sp.traceId).startsWith(TRACE_PREFIX)
          ) {
            matchedTracePrefixCount++;
          }
        }
      }
    }
  }
  return { spansExported, matchedTracePrefixCount };
}

async function exercisePhase(
  handle: PhaseHandle,
  otelEnabled: boolean,
  concurrency: number,
  durationMs: number,
  payloads: ReturnType<typeof createSizedPayloads>,
): Promise<S10PhaseMetrics> {
  const baseUrl = handle.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // Negative validation check
  const invalidRes = await fetch(`${baseUrl}/echo/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "",
      author: { id: 1, username: "a", verified: true },
      items: [{
        id: 1,
        text: "bad",
        tags: [],
        metrics: { likes: 0, reposts: 0 },
        nested: { region: "mars", flags: [] },
      }],
    }),
  });
  await invalidRes.arrayBuffer();
  const validationRejectOk = invalidRes.status === 400 ||
    invalidRes.status === 422;

  const tiers = {} as Record<"200b" | "10kb" | "100kb", PayloadTierMetrics>;
  for (const tierName of ["200b", "10kb", "100kb"] as const) {
    const spec = payloads[tierName];
    const burst = await runHttpBurst({
      concurrency,
      durationMs,
      requestFn: async (seq) => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (otelEnabled) {
          const suffix = seq.toString(16).padStart(8, "0");
          const spanId = seq.toString(16).padStart(16, "0");
          headers["traceparent"] = `00-${TRACE_PREFIX}${suffix}-${spanId}-01`;
        }
        const r = await fetch(`${baseUrl}/echo/validate`, {
          method: "POST",
          headers,
          body: spec.json,
        });
        if (r.status !== 200) {
          await r.arrayBuffer();
          return false;
        }
        const body = await r.json() as { ok?: boolean; checksum?: number };
        return body.ok === true && body.checksum === spec.expectedChecksum;
      },
    });
    const mbPerSec = Number(
      ((burst.rps * spec.bytes) / (1024 * 1024)).toFixed(3),
    );
    tiers[tierName] = {
      ...burst,
      tier: tierName,
      payloadBytes: spec.bytes,
      mbPerSec,
    };
  }

  const appMetrics = await handle.getAppMetrics();
  return {
    otelEnabled,
    validationRejectOk,
    tiers,
    peakCpuPct: appMetrics.peakCpuPct,
    peakMemMiB: appMetrics.peakMemMiB,
  };
}

export async function runS10S11(opts: S10S11Options): Promise<S10S11Result> {
  const concurrency = opts.concurrency ?? 16;
  const durationMs = opts.durationMs ?? 3000;
  const payloads = createSizedPayloads();

  let offMetrics!: S10PhaseMetrics;
  let onMetrics!: S10PhaseMetrics;
  let rawTraces = "";

  await opts.runWithPhase(0, async (handle) => {
    offMetrics = await exercisePhase(
      handle,
      false,
      concurrency,
      durationMs,
      payloads,
    );
  });

  await opts.runWithPhase(1, async (handle) => {
    onMetrics = await exercisePhase(
      handle,
      true,
      concurrency,
      durationMs,
      payloads,
    );
    if (handle.collectTraces) {
      await sleep(800);
      rawTraces = await handle.collectTraces();
    }
  });

  const taxTiers = {} as Record<"200b" | "10kb" | "100kb", OtlpTaxTierDelta>;
  for (const tierName of ["200b", "10kb", "100kb"] as const) {
    const off = offMetrics.tiers[tierName];
    const on = onMetrics.tiers[tierName];
    const throughputDeltaPct = off.rps > 0
      ? Number((((on.rps - off.rps) / off.rps) * 100).toFixed(2))
      : 0;
    const p99DeltaMs = Number(
      (on.latencyMs.p99 - off.latencyMs.p99).toFixed(2),
    );
    const p99DeltaPct = off.latencyMs.p99 > 0
      ? Number(((p99DeltaMs / off.latencyMs.p99) * 100).toFixed(2))
      : 0;
    taxTiers[tierName] = {
      rpsOff: off.rps,
      rpsOn: on.rps,
      throughputDeltaPct,
      p99OffMs: off.latencyMs.p99,
      p99OnMs: on.latencyMs.p99,
      p99DeltaMs,
      p99DeltaPct,
    };
  }

  const traceStats = parseOtlpTraceStats(rawTraces);
  const otlpVerified = traceStats.spansExported > 0 &&
    traceStats.matchedTracePrefixCount > 0;

  const noErrorsOff = Object.values(offMetrics.tiers).every((t) =>
    t.errors === 0
  );
  const noErrorsOn = Object.values(onMetrics.tiers).every((t) =>
    t.errors === 0
  );

  const passed = offMetrics.validationRejectOk &&
    onMetrics.validationRejectOk &&
    noErrorsOff &&
    noErrorsOn &&
    otlpVerified;

  return {
    track: "s10",
    s10ValidationOff: offMetrics,
    s11OtelOn: onMetrics,
    s11OtelTax: {
      tiers: taxTiers,
      memDeltaMiB: Number(
        (onMetrics.peakMemMiB - offMetrics.peakMemMiB).toFixed(2),
      ),
      spansExported: traceStats.spansExported,
      matchedTracePrefixCount: traceStats.matchedTracePrefixCount,
      otlpVerified,
    },
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["off-url", "on-url", "traces-file", "concurrency", "duration-ms"],
  });
  const offUrl = String(args["off-url"] ?? "http://127.0.0.1:8000");
  const onUrl = String(args["on-url"] ?? offUrl);
  const tracesFile = args["traces-file"] ? String(args["traces-file"]) : "";
  const out = await runS10S11({
    concurrency: args.concurrency ? Number(args.concurrency) : undefined,
    durationMs: args["duration-ms"] ? Number(args["duration-ms"]) : undefined,
    runWithPhase: async (otelEnabled, fn) => {
      await fn({
        baseUrl: otelEnabled === 1 ? onUrl : offUrl,
        getAppMetrics: () => Promise.resolve({ peakCpuPct: 0, peakMemMiB: 0 }),
        collectTraces: otelEnabled === 1 && tracesFile
          ? () => Deno.readTextFile(tracesFile)
          : undefined,
      });
    },
  });
  console.log(JSON.stringify(out, null, 2));
}
