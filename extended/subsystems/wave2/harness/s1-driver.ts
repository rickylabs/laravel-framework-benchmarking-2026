import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { type BurstResult, runHttpBurst } from "../../shared/harness-lib.ts";

export interface S1StreamCheck {
  ttfcMs: number;
  completeMs: number;
  delayMs: number;
  shellBeforeDeferred: boolean;
  passed: boolean;
}

export interface S1Result {
  track: "s1";
  baseUrl: string;
  ssrCheck: {
    status: number;
    detail200: boolean;
    detail404: boolean;
    hasSemanticElements: boolean;
    hasSeededChirps: boolean;
    passed: boolean;
  };
  streamingCheck: S1StreamCheck;
  ssrLoad: BurstResult;
  coldStart?: unknown;
  browserAudit?: unknown;
  passed: boolean;
}

export interface S1Options {
  baseUrl: string;
  ssrConcurrency?: number;
  ssrDurationMs?: number;
  deferDelayMs?: number;
  runLighthouseAudit?: () => Promise<unknown>;
  measureColdStart?: () => Promise<unknown>;
}

async function checkDeferredStreaming(
  baseUrl: string,
  delayMs: number,
): Promise<S1StreamCheck> {
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}/stream?delayMs=${delayMs}`);
  if (res.status !== 200 || !res.body) {
    throw new Error(`GET /stream returned ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let html = "";
  let ttfcMs = -1;
  let deferredAtMs = -1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      html += dec.decode(value, { stream: true });
      const now = performance.now() - t0;
      if (
        ttfcMs < 0 &&
        (html.includes('data-testid="stream-shell"') ||
          html.includes("data-testid='stream-shell'") ||
          html.includes("<h1"))
      ) {
        ttfcMs = now;
      }
      if (
        deferredAtMs < 0 &&
        (html.includes('data-testid="deferred-activity"') ||
          html.includes("data-testid='deferred-activity'"))
      ) {
        deferredAtMs = now;
      }
    }
  } finally {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // ignore
    }
  }
  const completeMs = performance.now() - t0;
  const shellSeen = html.includes("stream-shell") && html.includes("<h1");
  const deferredSeen = html.includes("deferred-activity");
  const gapMs = deferredAtMs >= 0 && ttfcMs >= 0
    ? deferredAtMs - ttfcMs
    : completeMs - ttfcMs;
  const shellBeforeDeferred = shellSeen && deferredSeen && ttfcMs >= 0 &&
    gapMs >= Math.max(30, delayMs * 0.4);
  return {
    ttfcMs: Number(Math.max(0, ttfcMs).toFixed(2)),
    completeMs: Number(completeMs.toFixed(2)),
    delayMs,
    shellBeforeDeferred,
    passed: shellSeen && deferredSeen && shellBeforeDeferred,
  };
}

export async function runS1(opts: S1Options): Promise<S1Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  const homeRes = await fetch(`${baseUrl}/`);
  const homeHtml = await homeRes.text();
  const hasSemanticElements = /<main[\s>]/i.test(homeHtml) &&
    /<header[\s>]/i.test(homeHtml) &&
    /<h1[\s>]/i.test(homeHtml) &&
    /name=["']description["']/i.test(homeHtml) &&
    homeHtml.includes("filter-input") &&
    homeHtml.includes("visible-count") &&
    homeHtml.includes("live-feed");
  const hasSeededChirps = homeHtml.includes("Chirp 1") &&
    homeHtml.includes("Chirp 50") &&
    homeHtml.includes("author1");

  const d1 = await fetch(`${baseUrl}/chirps/1`);
  const d1Text = await d1.text();
  const detail200 = d1.status === 200 && d1Text.includes("Chirp 1") &&
    d1Text.includes("author1");

  const dMissing = await fetch(`${baseUrl}/chirps/999999`);
  await dMissing.arrayBuffer();
  const detail404 = dMissing.status === 404;

  const ssrCheck = {
    status: homeRes.status,
    detail200,
    detail404,
    hasSemanticElements,
    hasSeededChirps,
    passed: homeRes.status === 200 && detail200 && detail404 &&
      hasSemanticElements && hasSeededChirps,
  };

  const streamingCheck = await checkDeferredStreaming(
    baseUrl,
    opts.deferDelayMs ?? 150,
  );

  const ssrLoad = await runHttpBurst({
    concurrency: opts.ssrConcurrency ?? 16,
    durationMs: opts.ssrDurationMs ?? 4000,
    requestFn: async () => {
      const r = await fetch(`${baseUrl}/`);
      await r.arrayBuffer();
      return r.status === 200;
    },
  });

  const browserAudit = opts.runLighthouseAudit
    ? await opts.runLighthouseAudit()
    : undefined;
  const coldStart = opts.measureColdStart
    ? await opts.measureColdStart()
    : undefined;

  const browserFilterOk = browserAudit &&
      typeof browserAudit === "object" &&
      "playwright" in browserAudit
    ? Boolean(
      (browserAudit as {
        playwright?: { domCheck?: { filterPassed?: boolean } };
      })
        .playwright?.domCheck?.filterPassed,
    )
    : true;

  const passed = ssrCheck.passed &&
    streamingCheck.passed &&
    ssrLoad.errors === 0 &&
    browserFilterOk;

  return {
    track: "s1",
    baseUrl,
    ssrCheck,
    streamingCheck,
    ssrLoad,
    ...(coldStart !== undefined ? { coldStart } : {}),
    ...(browserAudit !== undefined ? { browserAudit } : {}),
    passed,
  };
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["url", "concurrency", "duration-ms", "defer-ms"],
  });
  const baseUrl = String(args.url ?? "http://127.0.0.1:8000");
  const out = await runS1({
    baseUrl,
    ssrConcurrency: args.concurrency ? Number(args.concurrency) : undefined,
    ssrDurationMs: args["duration-ms"]
      ? Number(args["duration-ms"])
      : undefined,
    deferDelayMs: args["defer-ms"] ? Number(args["defer-ms"]) : undefined,
  });
  console.log(JSON.stringify(out, null, 2));
}
