import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import Redis from "ioredis";

interface SseEventRecord {
  seq: number;
  frameBuf: Buffer;
}

interface SseClient {
  token: string;
  resp: ServerResponse;
  lastSentSeq: number;
  closed: boolean;
  close: () => void;
}

interface PublishRequest {
  count?: number;
  payload?: unknown;
}

interface PublishResponse {
  published: number;
  firstSeq: number;
  lastSeq: number;
}

interface RevokeRequest {
  token?: string;
}

interface RevokeResponse {
  revoked: boolean;
  token: string;
}

interface S7StatsResponse {
  subscribers: number;
  published: number;
  lastSeq: number;
  revokedCount: number;
}

const K_REVOKED = "wave1:s7:encore:revoked";
const CH_REVOKE = "wave1:s7:encore:revoke_ch";
const CH_EVENTS = "wave1:s7:encore:events_ch";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

const MAX_BUFFER = parsePositiveInt(process.env.STREAM_MAX_BUFFER, 10_000);
const REDIS_URL = process.env.REDIS_URL || "";
const INSTANCE_ID = randomUUID();

const allClients = new Set<SseClient>();
const byToken = new Map<string, Set<SseClient>>();
const revokedTokens = new Set<string>();
let buffer: SseEventRecord[] = [];
let lastSeq = 0;
let publishedCount = 0;

let redisPub: Redis | null = null;
let redisSub: Redis | null = null;
let keepaliveTimer: NodeJS.Timeout | null = null;

function getSearchParams(req: IncomingMessage): URLSearchParams | null {
  const url = req.url ?? "";
  const qIdx = url.indexOf("?");
  if (qIdx === -1) return null;
  return new URLSearchParams(url.slice(qIdx + 1));
}

function extractToken(req: IncomingMessage, search: URLSearchParams | null): string | null {
  const qTok = search?.get("token");
  if (qTok && qTok.trim().length > 0) {
    return qTok.trim();
  }
  const authRaw = req.headers.authorization;
  const auth = Array.isArray(authRaw) ? authRaw[0] : authRaw;
  if (typeof auth === "string") {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim().length > 0) {
      return m[1].trim();
    }
  }
  return null;
}

function extractAfterSeq(req: IncomingMessage, search: URLSearchParams | null): number | null {
  const hdr = req.headers["last-event-id"];
  const rawHdr = Array.isArray(hdr) ? hdr[0] : hdr;
  if (rawHdr !== undefined) {
    const parsed = Number.parseInt(rawHdr.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  const qAfter = search?.get("after");
  if (qAfter !== null && qAfter !== undefined) {
    const parsed = Number.parseInt(qAfter.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

function deliverRecord(seq: number, frameBuf: Buffer): void {
  buffer.push({ seq, frameBuf });
  if (buffer.length > MAX_BUFFER + 1024) {
    buffer = buffer.slice(-MAX_BUFFER);
  }

  for (const client of allClients) {
    if (client.closed || seq <= client.lastSentSeq) {
      continue;
    }
    client.lastSentSeq = seq;
    try {
      client.resp.write(frameBuf);
    } catch {
      client.close();
    }
  }
}

function revokeLocally(token: string): void {
  revokedTokens.add(token);
  const set = byToken.get(token);
  if (!set) return;
  for (const client of Array.from(set)) {
    client.close();
  }
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const stream = api.raw(
  { expose: true, method: "GET", path: "/stream" },
  (req: IncomingMessage, resp: ServerResponse): void => {
    const search = getSearchParams(req);
    const token = extractToken(req, search);
    if (!token || revokedTokens.has(token)) {
      resp.writeHead(401, { "Content-Type": "application/json" });
      resp.end(JSON.stringify({ code: "UNAUTHORIZED" }));
      return;
    }

    const afterSeq = extractAfterSeq(req, search);
    req.socket?.setNoDelay(true);
    req.socket?.setTimeout(0);

    resp.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    resp.flushHeaders?.();
    resp.write(": connected\n\n");

    const client: SseClient = {
      token,
      resp,
      lastSentSeq: afterSeq !== null ? afterSeq : lastSeq,
      closed: false,
      close: () => {
        if (client.closed) return;
        client.closed = true;
        allClients.delete(client);
        const set = byToken.get(token);
        if (set) {
          set.delete(client);
          if (set.size === 0) {
            byToken.delete(token);
          }
        }
        try {
          resp.end();
        } catch {
          // ignore
        }
      },
    };

    req.on("close", client.close);
    resp.on("close", client.close);

    if (afterSeq !== null && buffer.length > 0) {
      const len = buffer.length;
      const windowStart = Math.max(0, len - MAX_BUFFER);
      for (let i = windowStart; i < len; i++) {
        const rec = buffer[i];
        if (rec.seq > client.lastSentSeq && !client.closed) {
          client.lastSentSeq = rec.seq;
          try {
            resp.write(rec.frameBuf);
          } catch {
            client.close();
            return;
          }
        }
      }
    }

    if (!client.closed && !revokedTokens.has(token)) {
      allClients.add(client);
      let set = byToken.get(token);
      if (!set) {
        set = new Set<SseClient>();
        byToken.set(token, set);
      }
      set.add(client);
    } else {
      client.close();
    }
  },
);

export const publish = api(
  { expose: true, method: "POST", path: "/publish" },
  async (params: PublishRequest): Promise<PublishResponse> => {
    const rawCount = Number(params.count ?? 1);
    const count = Number.isSafeInteger(rawCount) && rawCount >= 1 ? rawCount : 1;
    const payload = params.payload ?? null;
    const firstSeq = lastSeq + 1;

    for (let i = 0; i < count; i++) {
      const seq = ++lastSeq;
      publishedCount++;
      const frame = `id: ${seq}\ndata: ${JSON.stringify({ seq, payload })}\n\n`;
      const frameBuf = Buffer.from(frame, "utf8");
      deliverRecord(seq, frameBuf);

      if (redisPub && count <= 10) {
        void redisPub
          .publish(
            CH_EVENTS,
            JSON.stringify({ origin: INSTANCE_ID, seq, payload }),
          )
          .catch(() => {});
      }
    }

    return {
      published: count,
      firstSeq,
      lastSeq,
    };
  },
);

export const revoke = api(
  { expose: true, method: "POST", path: "/revoke" },
  async (params: RevokeRequest): Promise<RevokeResponse> => {
    const token = typeof params.token === "string" ? params.token.trim() : "";
    if (!token) {
      return { revoked: true, token: "" };
    }
    revokeLocally(token);
    if (redisPub) {
      await Promise.all([
        redisPub.sadd(K_REVOKED, token),
        redisPub.publish(CH_REVOKE, token),
      ]).catch(() => {});
    }
    return { revoked: true, token };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<S7StatsResponse> => {
    return {
      subscribers: allClients.size,
      published: publishedCount,
      lastSeq,
      revokedCount: revokedTokens.size,
    };
  },
);

if (process.env.WAVE1_RUNTIME === "1" && isMainThread) {
  if (REDIS_URL) {
    redisPub = new Redis(REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: false,
    });
    redisSub = new Redis(REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: false,
    });

    void redisPub
      .smembers(K_REVOKED)
      .then((list) => {
        for (const tok of list) {
          revokedTokens.add(tok);
        }
      })
      .catch(() => {});

    void redisSub.subscribe(CH_REVOKE, CH_EVENTS).catch(() => {});
    redisSub.on("message", (channel, message) => {
      if (channel === CH_REVOKE) {
        revokeLocally(message);
      } else if (channel === CH_EVENTS) {
        try {
          const parsed = JSON.parse(message) as {
            origin?: string;
            seq?: number;
            payload?: unknown;
          };
          if (parsed.origin && parsed.origin !== INSTANCE_ID) {
            const seq = Number(parsed.seq ?? 0);
            if (seq > lastSeq) {
              lastSeq = seq;
              publishedCount++;
              deliverRecord(
                seq,
                Buffer.from(
                  `id: ${seq}\ndata: ${JSON.stringify({ seq, payload: parsed.payload ?? null })}\n\n`,
                  "utf8",
                ),
              );
            }
          }
        } catch {
          // ignore malformed pubsub event
        }
      }
    });
  }

  const pingBuf = Buffer.from(": keepalive\n\n", "utf8");
  keepaliveTimer = setInterval(() => {
    for (const client of allClients) {
      if (!client.closed) {
        try {
          client.resp.write(pingBuf);
        } catch {
          client.close();
        }
      }
    }
  }, 20_000);
  keepaliveTimer.unref();

  const stop = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    for (const client of Array.from(allClients)) {
      client.close();
    }
    void Promise.allSettled([redisSub?.quit(), redisPub?.quit()]);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
