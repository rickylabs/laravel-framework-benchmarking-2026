import { parseArgs } from "jsr:@std/cli@^1.0.14/parse-args";
import { percentile } from "../../../../harness/analyze.ts";

export interface S7Stats {
  subscribers: number;
  published: number;
  lastSeq: number;
  revokedCount: number;
}

export interface S7TierResult {
  subscribers: number;
  publishedMessages: number;
  expectedDeliveries: number;
  receivedDeliveries: number;
  missedDeliveries: number;
  sustainedDeliveredEventsPerSec: number;
  deliveryLatencyMs: { p50: number; p95: number; p99: number; max: number };
  appRssMiB: number | null;
  deltaRssMiB: number | null;
  miBPer1kSockets: number | null;
}

export interface S7Result {
  track: "s7";
  baseUrl: string;
  baselineRssMiB: number | null;
  tiers: S7TierResult[];
  resumeCheck: {
    missedCount: number;
    receivedInOrder: boolean;
    passed: boolean;
  };
  revocationCheck: {
    revocationCloseMs: number;
    postRevokeStatus: number;
    keeperReceivedAfterRevoke: boolean;
    passed: boolean;
  };
}

export interface S7Options {
  baseUrl: string;
  tiers?: number[];
  messagesPerTier?: number;
  sampleRssMiB?: () => Promise<number | null>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface SseClient {
  token: string;
  closedPromise: Promise<void>;
  close: () => void;
  setOnEvent: (
    fn: (seq: number, payload: unknown, tsMs: number) => void,
  ) => void;
  waitEvent: (
    pred: (seq: number, payload: unknown) => boolean,
    timeoutMs?: number,
  ) => Promise<{ seq: number; payload: unknown }>;
}

async function connectSseClient(
  baseUrl: string,
  token: string,
  lastEventId?: string,
): Promise<SseClient> {
  const ctrl = new AbortController();
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  if (lastEventId !== undefined) {
    headers["Last-Event-ID"] = lastEventId;
  }
  const url = `${baseUrl}/stream?token=${encodeURIComponent(token)}`;
  const res = await fetch(url, { headers, signal: ctrl.signal });
  if (res.status !== 200 || !res.body) {
    const txt = await res.text().catch(() => "");
    throw new Error(`SSE connect failed (${res.status}) for ${token}: ${txt}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let onEvent:
    | ((seq: number, payload: unknown, tsMs: number) => void)
    | undefined;
  const bufferedEvents: Array<{ seq: number; payload: unknown }> = [];
  const waiters: Array<{
    pred: (seq: number, payload: unknown) => boolean;
    resolve: (ev: { seq: number; payload: unknown }) => void;
    reject: (err: unknown) => void;
  }> = [];

  const handleFrame = (frame: string) => {
    let id = "";
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.length === 0 || line.startsWith(":")) continue;
      const idx = line.indexOf(":");
      const field = idx === -1 ? line : line.slice(0, idx);
      let val = idx === -1 ? "" : line.slice(idx + 1);
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "id") id = val;
      else if (field === "data") dataLines.push(val);
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as {
        seq?: number;
        payload?: unknown;
      };
      const seq = Number(parsed.seq ?? id);
      const payload = parsed.payload ?? parsed;
      const now = performance.now();
      if (onEvent) {
        onEvent(seq, payload, now);
      } else {
        let matched = false;
        for (let i = 0; i < waiters.length; i++) {
          if (waiters[i].pred(seq, payload)) {
            const [w] = waiters.splice(i, 1);
            w.resolve({ seq, payload });
            matched = true;
            break;
          }
        }
        if (!matched) {
          bufferedEvents.push({ seq, payload });
        }
      }
    } catch {
      // ignore malformed keepalives
    }
  };

  const closedPromise = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (buf.trim().length > 0) handleFrame(buf);
          break;
        }
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        while (true) {
          const splitAt = buf.indexOf("\n\n");
          if (splitAt === -1) break;
          const frame = buf.slice(0, splitAt);
          buf = buf.slice(splitAt + 2);
          handleFrame(frame);
        }
      }
    } catch {
      // connection aborted or closed
    } finally {
      for (const w of waiters.splice(0)) {
        w.reject(new Error("SSE stream closed"));
      }
    }
  })();

  return {
    token,
    closedPromise,
    close: () => {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // ignore
      }
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    },
    setOnEvent: (fn) => {
      onEvent = fn;
    },
    waitEvent: async (pred, timeoutMs = 8000) => {
      const idx = bufferedEvents.findIndex((e) => pred(e.seq, e.payload));
      if (idx >= 0) {
        return bufferedEvents.splice(idx, 1)[0];
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const wIdx = waiters.findIndex((x) => x.resolve === wrappedResolve);
          if (wIdx >= 0) waiters.splice(wIdx, 1);
          reject(
            new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`),
          );
        }, timeoutMs);
        const wrappedResolve = (ev: { seq: number; payload: unknown }) => {
          clearTimeout(timer);
          resolve(ev);
        };
        waiters.push({
          pred,
          resolve: wrappedResolve,
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
  };
}

async function publishMsg(
  baseUrl: string,
  payload: unknown,
  count = 1,
): Promise<{ published: number; firstSeq: number; lastSeq: number }> {
  const res = await fetch(`${baseUrl}/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count, payload }),
  });
  if (!res.ok) {
    throw new Error(`POST /publish failed: ${res.status}`);
  }
  return await res.json();
}

export async function runS7(opts: S7Options): Promise<S7Result> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const up = await fetch(`${baseUrl}/up`);
  if (up.status !== 200) throw new Error(`GET /up failed: ${up.status}`);
  await up.arrayBuffer();

  // Verify unauthenticated stream returns 401
  const unauth = await fetch(`${baseUrl}/stream`);
  await unauth.arrayBuffer();
  if (unauth.status !== 401) {
    throw new Error(
      `Unauthenticated /stream expected 401, got ${unauth.status}`,
    );
  }

  const baselineRssMiB = opts.sampleRssMiB ? await opts.sampleRssMiB() : null;
  const tiers = opts.tiers ?? [100, 1000, 2500];
  const messagesPerTier = opts.messagesPerTier ?? 10;
  const tierResults: S7TierResult[] = [];

  for (const subCount of tiers) {
    const clients: SseClient[] = [];
    try {
      const batchSize = 50;
      for (let off = 0; off < subCount; off += batchSize) {
        const count = Math.min(batchSize, subCount - off);
        const batch = await Promise.all(
          Array.from(
            { length: count },
            (_, j) =>
              connectSseClient(baseUrl, `tok-sub-${subCount}-${off + j}`),
          ),
        );
        clients.push(...batch);
      }

      // Wait briefly until server reflects subscriber count
      const subDeadline = Date.now() + 5000;
      while (Date.now() < subDeadline) {
        const stRes = await fetch(`${baseUrl}/stats`);
        if (stRes.ok) {
          const st = await stRes.json() as S7Stats;
          if (st.subscribers >= subCount) break;
        }
        await sleep(50);
      }
      await sleep(300);

      const appRssMiB = opts.sampleRssMiB ? await opts.sampleRssMiB() : null;
      const deltaRssMiB = appRssMiB !== null && baselineRssMiB !== null
        ? Number((appRssMiB - baselineRssMiB).toFixed(2))
        : null;
      const miBPer1kSockets = deltaRssMiB !== null
        ? Number(((deltaRssMiB / subCount) * 1000).toFixed(2))
        : null;

      const sentAtByTag = new Map<string, number>();
      const latencies: number[] = [];
      let firstSentMs = 0;
      let lastReceivedMs = 0;
      let receivedCount = 0;
      const expectedDeliveries = subCount * messagesPerTier;

      let resolveAllDone: (() => void) | undefined;
      const allDonePromise = new Promise<void>((r) => {
        resolveAllDone = r;
      });

      for (const c of clients) {
        c.setOnEvent((_seq, payload, rxMs) => {
          if (payload && typeof payload === "object" && "tag" in payload) {
            const tag = String((payload as { tag: unknown }).tag);
            const txMs = sentAtByTag.get(tag);
            if (txMs !== undefined) {
              latencies.push(Math.max(0, rxMs - txMs));
              lastReceivedMs = Math.max(lastReceivedMs, rxMs);
              receivedCount++;
              if (receivedCount >= expectedDeliveries && resolveAllDone) {
                resolveAllDone();
              }
            }
          }
        });
      }

      firstSentMs = performance.now();
      for (let m = 0; m < messagesPerTier; m++) {
        const tag = `tier-${subCount}-msg-${m}`;
        sentAtByTag.set(tag, performance.now());
        await publishMsg(baseUrl, { tag, idx: m }, 1);
      }

      await Promise.race([
        allDonePromise,
        sleep(15_000).then(() => {
          throw new Error(
            `S7 tier ${subCount} timed out: received ${receivedCount}/${expectedDeliveries}`,
          );
        }),
      ]);

      const sorted = [...latencies].sort((a, b) => a - b);
      const elapsedSec = Math.max(0.001, (lastReceivedMs - firstSentMs) / 1000);
      tierResults.push({
        subscribers: subCount,
        publishedMessages: messagesPerTier,
        expectedDeliveries,
        receivedDeliveries: receivedCount,
        missedDeliveries: Math.max(0, expectedDeliveries - receivedCount),
        sustainedDeliveredEventsPerSec: Number(
          (receivedCount / elapsedSec).toFixed(2),
        ),
        deliveryLatencyMs: {
          p50: Number((percentile(sorted, 50) ?? 0).toFixed(2)),
          p95: Number((percentile(sorted, 95) ?? 0).toFixed(2)),
          p99: Number((percentile(sorted, 99) ?? 0).toFixed(2)),
          max: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
        },
        appRssMiB,
        deltaRssMiB,
        miBPer1kSockets,
      });
    } finally {
      for (const c of clients) c.close();
      await Promise.race([
        Promise.allSettled(clients.map((c) => c.closedPromise)),
        sleep(3000),
      ]);
      const drainDeadline = Date.now() + 2000;
      while (Date.now() < drainDeadline) {
        const stRes = await fetch(`${baseUrl}/stats`).catch(() => null);
        if (stRes?.ok) {
          const st = (await stRes.json().catch(() => null)) as
            | { subscribers?: number }
            | null;
          if (st && st.subscribers === 0) break;
        }
        await sleep(50);
      }
      await sleep(100);
    }
  }

  // Resume check via Last-Event-ID
  const resumeTok = `tok-resume-${Date.now()}`;
  const c1 = await connectSseClient(baseUrl, resumeTok);
  let anchorSeq = 0;
  try {
    await publishMsg(baseUrl, { kind: "anchor" }, 1);
    const ev = await c1.waitEvent((_s, p) =>
      Boolean(
        p && typeof p === "object" &&
          (p as { kind?: string }).kind === "anchor",
      )
    );
    anchorSeq = ev.seq;
  } finally {
    c1.close();
    await c1.closedPromise;
  }

  const missedCount = 5;
  const expectedSeqs: number[] = [];
  for (let i = 0; i < missedCount; i++) {
    const pub = await publishMsg(baseUrl, { kind: "missed", idx: i }, 1);
    expectedSeqs.push(pub.lastSeq);
  }
  const c2 = await connectSseClient(baseUrl, resumeTok, String(anchorSeq));
  const gotSeqs: number[] = [];
  try {
    for (let i = 0; i < missedCount; i++) {
      const ev = await c2.waitEvent((seq) => seq > anchorSeq);
      gotSeqs.push(ev.seq);
    }
  } finally {
    c2.close();
    await c2.closedPromise;
  }
  const receivedInOrder = gotSeqs.length === expectedSeqs.length &&
    gotSeqs.every((s, idx) => s === expectedSeqs[idx]);
  if (!receivedInOrder) {
    throw new Error(
      `S7 resume mismatch: expected [${expectedSeqs.join(",")}], got [${
        gotSeqs.join(",")
      }]`,
    );
  }

  // Live revocation <= 2.0s while keeper remains alive
  const targetTok = `tok-revoke-target-${Date.now()}`;
  const keeperTok = `tok-revoke-keeper-${Date.now()}`;
  const targetClient = await connectSseClient(baseUrl, targetTok);
  const keeperClient = await connectSseClient(baseUrl, keeperTok);
  try {
    await sleep(150);
    const revokeStartMs = performance.now();
    const revRes = await fetch(`${baseUrl}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: targetTok }),
    });
    if (!revRes.ok) throw new Error(`POST /revoke failed: ${revRes.status}`);
    await revRes.arrayBuffer();

    const remainingMs = Math.max(
      1,
      2000 - Math.round(performance.now() - revokeStartMs),
    );
    const outcome = await Promise.race([
      targetClient.closedPromise.then(() => "closed" as const),
      sleep(remainingMs).then(() => "timeout" as const),
    ]);
    if (outcome === "timeout") {
      throw new Error(
        "S7 target SSE client did not close within 2000ms after /revoke",
      );
    }
    const revocationCloseMs = Math.round(performance.now() - revokeStartMs);

    const postRevoke = await fetch(
      `${baseUrl}/stream?token=${encodeURIComponent(targetTok)}`,
    );
    await postRevoke.arrayBuffer();
    if (postRevoke.status !== 401) {
      throw new Error(
        `Revoked token reconnect expected 401, got ${postRevoke.status}`,
      );
    }

    await publishMsg(baseUrl, { kind: "after-revoke" }, 1);
    await keeperClient.waitEvent((_s, p) =>
      Boolean(
        p && typeof p === "object" &&
          (p as { kind?: string }).kind === "after-revoke",
      )
    );

    return {
      track: "s7",
      baseUrl,
      baselineRssMiB,
      tiers: tierResults,
      resumeCheck: {
        missedCount,
        receivedInOrder,
        passed: receivedInOrder,
      },
      revocationCheck: {
        revocationCloseMs,
        postRevokeStatus: postRevoke.status,
        keeperReceivedAfterRevoke: true,
        passed: revocationCloseMs <= 2000 && postRevoke.status === 401,
      },
    };
  } finally {
    targetClient.close();
    keeperClient.close();
    await Promise.all([targetClient.closedPromise, keeperClient.closedPromise]);
  }
}

if (import.meta.main) {
  const args = parseArgs(Deno.args, {
    string: ["base-url", "tiers", "messages", "out"],
  });
  const baseUrl = String(args["base-url"] ?? "");
  if (!baseUrl) {
    console.error("Missing --base-url");
    Deno.exit(2);
  }
  const tiers = args.tiers
    ? String(args.tiers).split(",").map((x) => Number(x.trim())).filter((n) =>
      n > 0
    )
    : undefined;
  const messagesPerTier = args.messages ? Number(args.messages) : undefined;
  const res = await runS7({ baseUrl, tiers, messagesPerTier });
  const json = JSON.stringify(res, null, 2);
  if (args.out) await Deno.writeTextFile(String(args.out), json + "\n");
  console.log(json);
}
