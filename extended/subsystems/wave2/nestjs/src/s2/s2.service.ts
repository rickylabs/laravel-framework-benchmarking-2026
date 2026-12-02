import { randomBytes } from "node:crypto";
import {
  Injectable,
  UnauthorizedException,
  UnprocessableEntityException,
} from "@nestjs/common";

export interface AuthContext {
  token: string;
  role: "reader" | "writer" | "admin";
}

export interface InternalChirp {
  id: number;
  text: string;
  authorId: number;
}

export interface InternalAuthorStats {
  authorId: number;
  username: string;
  chirpCount: number;
  followersCount: number;
  likesTotal: number;
}

export interface InternalUnread {
  authorId: number;
  unreadCount: number;
}

export interface BffHopInfo {
  service: "feed" | "author-stats" | "notifications";
  traceId: string;
  authorized: boolean;
}

export interface BffDashboardResponse {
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

export function resolveTraceContext(headerVal: string | string[] | undefined): {
  traceId: string;
  traceparent: string;
} {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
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

@Injectable()
export class S2Service {
  readonly mode =
    (process.env.BFF_MODE || "in-process").toLowerCase().trim() === "http"
      ? "http"
      : "in-process";
  private readonly port = Number(process.env.PORT ?? "8000") || 8000;

  private readonly validTokens = new Map<string, "reader" | "writer" | "admin">(
    [
      [process.env.READER_TOKEN || "tok-reader", "reader"],
      [process.env.WRITER_TOKEN || "tok-writer", "writer"],
      [process.env.ADMIN_TOKEN || "tok-admin", "admin"],
    ],
  );

  private readonly cache = new Map<
    number,
    {
      authorStats: InternalAuthorStats;
      feed: InternalChirp[];
      unreadCount: number;
    }
  >();

  private cacheHits = 0;
  private cacheMisses = 0;
  private internalHops = 0;

  authenticateBearer(authHeader: string | string[] | undefined): AuthContext {
    const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (typeof raw !== "string") {
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }
    const m = raw.match(/^Bearer\s+(.+)$/i);
    const token = m?.[1]?.trim();
    if (!token) {
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }
    const role = this.validTokens.get(token);
    if (!role) {
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }
    return { token, role };
  }

  validateAuthorId(raw: unknown): number {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id < 1 || id > 10) {
      throw new UnprocessableEntityException({
        code: "VALIDATION_ERROR",
        message: "authorId must be an integer between 1 and 10.",
      });
    }
    return id;
  }

  internalFeed(authorId: number): InternalChirp[] {
    return Array.from({ length: 20 }, (_, idx) => {
      const seq = idx + 1;
      const chirpId = (authorId - 1) * 20 + seq;
      return {
        id: chirpId,
        text: `Author ${authorId} chirp ${seq}`,
        authorId,
      };
    });
  }

  internalAuthorStats(authorId: number): InternalAuthorStats {
    return {
      authorId,
      username: `author${authorId}`,
      chirpCount: 20,
      followersCount: 100 + authorId * 20,
      likesTotal: 500 + authorId * 40,
    };
  }

  internalUnread(authorId: number): InternalUnread {
    return {
      authorId,
      unreadCount: 3 + (authorId % 5),
    };
  }

  private async fetchInternalJson<T>(
    path: string,
    authorization: string,
    traceId: string,
  ): Promise<{ data: T; traceId: string; authorized: boolean }> {
    const childTraceparent = `00-${traceId}-${makeSpanId()}-01`;
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      headers: {
        authorization,
        traceparent: childTraceparent,
      },
    });
    if (!res.ok) {
      throw new UnauthorizedException({ code: "UNAUTHORIZED" });
    }
    const echoedTraceId = res.headers.get("x-trace-id") || traceId;
    const data = (await res.json()) as T;
    return { data, traceId: echoedTraceId, authorized: true };
  }

  async getDashboard(params: {
    authorIdRaw: unknown;
    bypassCache: boolean;
    authHeader: string | string[] | undefined;
    traceparentHeader: string | string[] | undefined;
  }): Promise<
    { body: BffDashboardResponse; cacheHeader: "HIT" | "MISS" | "BYPASS" }
  > {
    const auth = this.authenticateBearer(params.authHeader);
    const authorId = this.validateAuthorId(params.authorIdRaw);
    const trace = resolveTraceContext(params.traceparentHeader);

    if (!params.bypassCache) {
      const cached = this.cache.get(authorId);
      if (cached) {
        this.cacheHits++;
        return {
          cacheHeader: "HIT",
          body: {
            authorId,
            mode: this.mode,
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
          },
        };
      }
    }

    let feed: InternalChirp[];
    let authorStats: InternalAuthorStats;
    let unread: InternalUnread;
    let hops: BffHopInfo[];

    if (this.mode === "http") {
      const authValue = `Bearer ${auth.token}`;
      const [fRes, aRes, nRes] = await Promise.all([
        this.fetchInternalJson<InternalChirp[]>(
          `/internal/feed?authorId=${authorId}`,
          authValue,
          trace.traceId,
        ),
        this.fetchInternalJson<InternalAuthorStats>(
          `/internal/authors/${authorId}/stats`,
          authValue,
          trace.traceId,
        ),
        this.fetchInternalJson<InternalUnread>(
          `/internal/notifications/unread?authorId=${authorId}`,
          authValue,
          trace.traceId,
        ),
      ]);
      feed = fRes.data;
      authorStats = aRes.data;
      unread = nRes.data;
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
      const [f, a, n] = await Promise.all([
        Promise.resolve(this.internalFeed(authorId)),
        Promise.resolve(this.internalAuthorStats(authorId)),
        Promise.resolve(this.internalUnread(authorId)),
      ]);
      feed = f;
      authorStats = a;
      unread = n;
      hops = [
        { service: "feed", traceId: trace.traceId, authorized: true },
        { service: "author-stats", traceId: trace.traceId, authorized: true },
        { service: "notifications", traceId: trace.traceId, authorized: true },
      ];
    }

    this.internalHops += 3;

    if (params.bypassCache) {
      return {
        cacheHeader: "BYPASS",
        body: {
          authorId,
          mode: this.mode,
          cache: "BYPASS",
          authorStats,
          feed,
          unreadCount: unread.unreadCount,
          traceparent: trace.traceparent,
          hops,
        },
      };
    }

    this.cacheMisses++;
    this.cache.set(authorId, {
      authorStats,
      feed,
      unreadCount: unread.unreadCount,
    });

    return {
      cacheHeader: "MISS",
      body: {
        authorId,
        mode: this.mode,
        cache: "MISS",
        authorStats,
        feed,
        unreadCount: unread.unreadCount,
        traceparent: trace.traceparent,
        hops,
      },
    };
  }

  invalidate(
    authorIdRaw: unknown,
    authHeader: string | string[] | undefined,
  ): { invalidated: true; authorId: number } {
    this.authenticateBearer(authHeader);
    const authorId = this.validateAuthorId(authorIdRaw);
    this.cache.delete(authorId);
    return { invalidated: true, authorId };
  }

  getStats(): {
    mode: string;
    cacheHits: number;
    cacheMisses: number;
    internalHops: number;
  } {
    return {
      mode: this.mode,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      internalHops: this.internalHops,
    };
  }
}
