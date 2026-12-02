import { Redis } from "ioredis";
import { randomUUID } from "node:crypto";

const QUOTA_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local member = ARGV[3]
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local cutoff = nowMs - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retrySec = 1
  if oldest[2] then
    local resetMs = tonumber(oldest[2]) + windowMs - nowMs
    retrySec = math.max(1, math.ceil(resetMs / 1000))
  end
  return {0, retrySec}
end
redis.call('ZADD', key, nowMs, member)
redis.call('PEXPIRE', key, windowMs + 1000)
return {1, 0}
`;

export const CHANNEL_STREAM_EVENTS = "chirper:stream_events";
export const CHANNEL_TOKEN_REVOKED = "chirper:token_revoked";
const LIST_VER_KEY = "chirper:list_ver";

let client: Redis | null = null;
let quotaScriptRegistered = false;

export function getRedisClient(): Redis | null {
  const url = process.env.REDIS_URL?.trim();
  if (!url) {
    return null;
  }
  if (!client) {
    client = new Redis(url, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    client.on("error", () => {
      // Suppress unhandled error events; callers handle fallback cleanly.
    });
  }
  return client;
}

export async function closeRedisClient(): Promise<void> {
  if (client) {
    await client.quit().catch(() => {});
    client = null;
  }
}

export interface QuotaCheckResult {
  allowed: boolean;
  retryAfterSec: number;
}

export async function checkAndConsumeQuota(
  principal: string,
  maxRequests: number,
  windowSeconds: number,
): Promise<QuotaCheckResult> {
  const redis = getRedisClient();
  if (!redis) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (!quotaScriptRegistered) {
    redis.defineCommand("chirperQuota", {
      numberOfKeys: 1,
      lua: QUOTA_LUA,
    });
    quotaScriptRegistered = true;
  }
  const key = `chirper:quota:${principal}`;
  const windowMs = Math.max(1, windowSeconds) * 1000;
  const member = `${Date.now()}:${randomUUID()}`;
  const typedRedis = redis as Redis & {
    chirperQuota(
      key: string,
      limit: number,
      windowMs: number,
      member: string,
    ): Promise<[number, number]>;
  };
  const [allowed, retryAfter] = await typedRedis.chirperQuota(
    key,
    maxRequests,
    windowMs,
    member,
  );
  return {
    allowed: Number(allowed) === 1,
    retryAfterSec: Math.max(1, Number(retryAfter) || 1),
  };
}

export async function getListCacheVersion(): Promise<string> {
  const redis = getRedisClient();
  if (!redis) {
    return "0";
  }
  const val = await redis.get(LIST_VER_KEY).catch(() => null);
  return val ?? "0";
}

export async function getCachedJson<T>(key: string): Promise<T | null> {
  const redis = getRedisClient();
  if (!redis) {
    return null;
  }
  const raw = await redis.get(key).catch(() => null);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function setCachedJson(
  key: string,
  value: unknown,
  ttlSeconds = 60,
): Promise<void> {
  const redis = getRedisClient();
  if (!redis) {
    return;
  }
  await redis.set(key, JSON.stringify(value), "EX", ttlSeconds).catch(() => {});
}

export async function getChirpCacheGeneration(chirpId: number): Promise<string> {
  const redis = getRedisClient();
  if (!redis) {
    return "0";
  }
  const val = await redis.get(`chirper:chirp:gen:${chirpId}`).catch(() => null);
  return val ?? "0";
}

export async function invalidateChirpAndListCache(chirpId?: number): Promise<void> {
  const redis = getRedisClient();
  if (!redis) {
    return;
  }
  const pipeline = redis.multi();
  if (typeof chirpId === "number") {
    pipeline.incr(`chirper:chirp:gen:${chirpId}`);
  }
  pipeline.incr(LIST_VER_KEY);
  await pipeline.exec().catch(() => {});
}

export async function markTokenRevokedInRedis(tokenHash: string): Promise<void> {
  const redis = getRedisClient();
  if (!redis) {
    return;
  }
  const pipeline = redis.multi();
  pipeline.set(`chirper:revoked:${tokenHash}`, "1", "EX", 86400);
  pipeline.publish(CHANNEL_TOKEN_REVOKED, tokenHash);
  await pipeline.exec().catch(() => {});
}

export type RedisRevocationState = "revoked" | "active" | "error";

export async function isTokenRevokedInRedis(tokenHash: string): Promise<RedisRevocationState> {
  const redis = getRedisClient();
  if (!redis) {
    return "error";
  }
  try {
    const val = await redis.get(`chirper:revoked:${tokenHash}`);
    return val === "1" ? "revoked" : "active";
  } catch {
    return "error";
  }
}

export async function notifyStreamEvent(seq: number): Promise<void> {
  const redis = getRedisClient();
  if (!redis) {
    return;
  }
  await redis.publish(CHANNEL_STREAM_EVENTS, String(seq)).catch(() => {});
}

export async function createRedisSubscriber(handlers: {
  onStreamEvent: (seq: number) => void;
  onTokenRevoked: (tokenHash: string) => void;
}): Promise<Redis | null> {
  const base = getRedisClient();
  if (!base) {
    return null;
  }
  const sub = base.duplicate();
  sub.on("error", () => {});
  sub.on("message", (channel, message) => {
    if (channel === CHANNEL_STREAM_EVENTS) {
      const seq = Number.parseInt(message, 10);
      if (Number.isFinite(seq)) {
        handlers.onStreamEvent(seq);
      }
    } else if (channel === CHANNEL_TOKEN_REVOKED) {
      handlers.onTokenRevoked(message);
    }
  });
  await sub.subscribe(CHANNEL_STREAM_EVENTS, CHANNEL_TOKEN_REVOKED);
  return sub;
}
