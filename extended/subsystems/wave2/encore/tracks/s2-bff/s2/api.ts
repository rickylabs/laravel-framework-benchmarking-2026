import { randomBytes } from "node:crypto";
import { api, type Query } from "encore.dev/api";
import { type APICallMeta, currentRequest } from "encore.dev";
import { HttpError } from "./encore.service.js";

interface InternalChirp {
  id: number;
  text: string;
  authorId: number;
}

interface InternalAuthorStats {
  authorId: number;
  username: string;
  chirpCount: number;
  followersCount: number;
  likesTotal: number;
}

interface InternalUnread {
  authorId: number;
  unreadCount: number;
}

interface BffHopInfo {
  service: "feed" | "author-stats" | "notifications";
  traceId: string;
  authorized: boolean;
}

interface BffDashboardResponse {
  authorId: number;
  mode: string;
  cache: "HIT" | "MISS" | "BYPASS";
  authorStats: InternalAuthorStats;
  feed: InternalChirp[];
  unreadCount: number;
  traceparent: string;
  hops: BffHopInfo[];
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function makeTraceId(): string {
  return randomBytes(16).toString("hex");
}

function makeSpanId(): string {
  return randomBytes(8).toString("hex");
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function resolveTraceContext(headerVal: string | undefined): {
  traceId: string;
  traceparent: string;
} {
  if (headerVal) {
    const trimmed = headerVal.trim();
    const match = trimmed.match(TRACEPARENT_RE);
    if (match) {
      return {
        traceId: match[1].toLowerCase(),
        traceparent: trimmed,
      };
    }
  }
  const traceId = makeTraceId();
  return {
    traceId,
    traceparent: `00-${traceId}-${makeSpanId()}-01`,
  };
}

function setResponseHeaders(headers: Record<string, string>): void {
  const req = currentRequest();
  if (req?.type !== "api-call" || !req.middlewareData) return;
  const existing =
    (req.middlewareData.headers as Record<string, string> | undefined) ?? {};
  req.middlewareData.headers = { ...existing, ...headers };
}

const MODE =
  (process.env.BFF_MODE || "http").toLowerCase().trim() === "in-process"
    ? "in-process"
    : "http";
const PORT = Number(process.env.PORT ?? "8000") || 8000;

const VALID_TOKENS = new Set<string>([
  process.env.READER_TOKEN || "tok-reader",
  process.env.WRITER_TOKEN || "tok-writer",
  process.env.ADMIN_TOKEN || "tok-admin",
]);

const dashboardCache = new Map<
  number,
  {
    authorStats: InternalAuthorStats;
    feed: InternalChirp[];
    unreadCount: number;
  }
>();

let cacheHits = 0;
let cacheMisses = 0;
let internalHops = 0;

function requireBearerAuth(): string {
  const req = currentRequest() as APICallMeta | undefined;
  const raw = getHeader(req?.headers, "authorization");
  if (!raw) {
    throw new HttpError(401, "UNAUTHORIZED", "Missing bearer token.");
  }
  const m = raw.match(/^Bearer\s+(.+)$/i);
  const tok = m?.[1]?.trim();
  if (!tok || !VALID_TOKENS.has(tok)) {
    throw new HttpError(401, "UNAUTHORIZED", "Invalid bearer token.");
  }
  return tok;
}

function validateAuthorId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1 || id > 10) {
    throw new HttpError(
      422,
      "VALIDATION_ERROR",
      "authorId must be an integer between 1 and 10.",
    );
  }
  return id;
}

function buildFeed(authorId: number): InternalChirp[] {
  return Array.from({ length: 20 }, (_, idx) => {
    const seq = idx + 1;
    return {
      id: (authorId - 1) * 20 + seq,
      text: `Author ${authorId} chirp ${seq}`,
      authorId,
    };
  });
}

function buildAuthorStats(authorId: number): InternalAuthorStats {
  return {
    authorId,
    username: `author${authorId}`,
    chirpCount: 20,
    followersCount: 100 + authorId * 20,
    likesTotal: 500 + authorId * 40,
  };
}

function buildUnread(authorId: number): InternalUnread {
  return {
    authorId,
    unreadCount: 3 + (authorId % 5),
  };
}

async function fetchInternalJson<T>(
  path: string,
  token: string,
  traceId: string,
): Promise<{ data: T; traceId: string; authorized: boolean }> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      traceparent: `00-${traceId}-${makeSpanId()}-01`,
    },
  });
  if (!res.ok) {
    throw new HttpError(
      401,
      "UNAUTHORIZED",
      "Internal downstream call rejected.",
    );
  }
  const echoedTraceId = res.headers.get("x-trace-id") || traceId;
  const data = (await res.json()) as T;
  return { data, traceId: echoedTraceId, authorized: true };
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const internalFeed = api(
  { expose: true, method: "GET", path: "/internal/feed" },
  async (
    params: { authorId?: Query<number> },
  ): Promise<{ items: InternalChirp[] }> => {
    requireBearerAuth();
    const id = validateAuthorId(params.authorId ?? 1);
    const req = currentRequest() as APICallMeta | undefined;
    const trace = resolveTraceContext(getHeader(req?.headers, "traceparent"));
    setResponseHeaders({ "x-trace-id": trace.traceId });
    return { items: buildFeed(id) };
  },
);

export const internalAuthorStats = api(
  { expose: true, method: "GET", path: "/internal/authors/:id/stats" },
  async ({ id }: { id: number }): Promise<InternalAuthorStats> => {
    requireBearerAuth();
    const validId = validateAuthorId(id);
    const req = currentRequest() as APICallMeta | undefined;
    const trace = resolveTraceContext(getHeader(req?.headers, "traceparent"));
    setResponseHeaders({ "x-trace-id": trace.traceId });
    return buildAuthorStats(validId);
  },
);

export const internalUnread = api(
  { expose: true, method: "GET", path: "/internal/notifications/unread" },
  async (params: { authorId?: Query<number> }): Promise<InternalUnread> => {
    requireBearerAuth();
    const id = validateAuthorId(params.authorId ?? 1);
    const req = currentRequest() as APICallMeta | undefined;
    const trace = resolveTraceContext(getHeader(req?.headers, "traceparent"));
    setResponseHeaders({ "x-trace-id": trace.traceId });
    return buildUnread(id);
  },
);

export const dashboard = api(
  { expose: true, method: "GET", path: "/bff/dashboard" },
  async (params: {
    authorId?: Query<number>;
    bypassCache?: Query<string>;
  }): Promise<BffDashboardResponse> => {
    const token = requireBearerAuth();
    const authorId = validateAuthorId(params.authorId ?? 1);
    const req = currentRequest() as APICallMeta | undefined;
    const trace = resolveTraceContext(getHeader(req?.headers, "traceparent"));
    const cc = (getHeader(req?.headers, "cache-control") ?? "").toLowerCase();
    const bypassCache = params.bypassCache === "1" ||
      params.bypassCache === "true" ||
      cc.includes("no-cache");

    if (!bypassCache) {
      const cached = dashboardCache.get(authorId);
      if (cached) {
        cacheHits++;
        setResponseHeaders({ "X-Cache": "HIT" });
        return {
          authorId,
          mode: MODE,
          cache: "HIT",
          authorStats: cached.authorStats,
          feed: cached.feed,
          unreadCount: cached.unreadCount,
          traceparent: trace.traceparent,
          hops: [
            { service: "feed", traceId: trace.traceId, authorized: true },
            {
              service: "author-stats",
              traceId: trace.traceId,
              authorized: true,
            },
            {
              service: "notifications",
              traceId: trace.traceId,
              authorized: true,
            },
          ],
        };
      }
    }

    let feed: InternalChirp[];
    let authorStats: InternalAuthorStats;
    let unreadCount: number;
    let hops: BffHopInfo[];

    if (MODE === "http") {
      const [fRes, aRes, nRes] = await Promise.all([
        fetchInternalJson<{ items: InternalChirp[] } | InternalChirp[]>(
          `/internal/feed?authorId=${authorId}`,
          token,
          trace.traceId,
        ),
        fetchInternalJson<InternalAuthorStats>(
          `/internal/authors/${authorId}/stats`,
          token,
          trace.traceId,
        ),
        fetchInternalJson<InternalUnread>(
          `/internal/notifications/unread?authorId=${authorId}`,
          token,
          trace.traceId,
        ),
      ]);
      feed = Array.isArray(fRes.data) ? fRes.data : fRes.data.items;
      authorStats = aRes.data;
      unreadCount = nRes.data.unreadCount;
      hops = [
        { service: "feed", traceId: fRes.traceId, authorized: fRes.authorized },
        {
          service: "author-stats",
          traceId: aRes.traceId,
          authorized: aRes.authorized,
        },
        {
          service: "notifications",
          traceId: nRes.traceId,
          authorized: nRes.authorized,
        },
      ];
    } else {
      feed = buildFeed(authorId);
      authorStats = buildAuthorStats(authorId);
      unreadCount = buildUnread(authorId).unreadCount;
      hops = [
        { service: "feed", traceId: trace.traceId, authorized: true },
        { service: "author-stats", traceId: trace.traceId, authorized: true },
        { service: "notifications", traceId: trace.traceId, authorized: true },
      ];
    }

    internalHops += 3;

    if (bypassCache) {
      setResponseHeaders({ "X-Cache": "BYPASS" });
      return {
        authorId,
        mode: MODE,
        cache: "BYPASS",
        authorStats,
        feed,
        unreadCount,
        traceparent: trace.traceparent,
        hops,
      };
    }

    cacheMisses++;
    dashboardCache.set(authorId, { authorStats, feed, unreadCount });
    setResponseHeaders({ "X-Cache": "MISS" });

    return {
      authorId,
      mode: MODE,
      cache: "MISS",
      authorStats,
      feed,
      unreadCount,
      traceparent: trace.traceparent,
      hops,
    };
  },
);

export const invalidate = api(
  { expose: true, method: "POST", path: "/bff/invalidate" },
  async (params: {
    authorId?: number;
  }): Promise<{ invalidated: boolean; authorId: number }> => {
    requireBearerAuth();
    const authorId = validateAuthorId(params.authorId);
    dashboardCache.delete(authorId);
    return { invalidated: true, authorId };
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<{
    mode: string;
    cacheHits: number;
    cacheMisses: number;
    internalHops: number;
  }> => {
    return {
      mode: MODE,
      cacheHits,
      cacheMisses,
      internalHops,
    };
  },
);
