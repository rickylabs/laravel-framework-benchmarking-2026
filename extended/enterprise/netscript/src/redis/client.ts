/**
 * Redis sidecar coordination for `@netscript/kv/redis`, atomic rolling quotas
 * (`RateLimitStore`), cross-replica read-through cache, SSE pub/sub, and instant
 * token revocation fan-out.
 *
 * @module
 */

import { RedisKvAdapter } from '@netscript/kv/redis';
import type { WatchableKv } from '@netscript/kv';
import type { RateLimitDecision, RateLimitRequest, RateLimitStore } from '@netscript/service/rate-limit';
import { Redis } from 'ioredis';

const CACHE_LIST_GEN_KEY = 'chirper:cache:list_gen';
const REVOKED_SET_KEY = 'chirper:revoked:set';
const REVOKED_CHANNEL = 'chirper:revoked';
const STREAM_CHANNEL = 'chirper:stream:chirps';

const LUA_SLIDING_QUOTA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local resetAt = now + windowMs
  if oldest[2] ~= nil then
    resetAt = math.floor(tonumber(oldest[2]) + windowMs)
  end
  return {0, resetAt}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs + 5000)
return {1, now + windowMs}
`;

export interface EnterpriseRedisCoordinator {
  readonly cmd: Redis;
  readonly kv: WatchableKv;
  readonly quotaStore: RateLimitStore;
  consumeQuotaTracked(
    request: RateLimitRequest,
  ): Promise<{ readonly decision: RateLimitDecision; readonly member: string }>;
  releaseQuotaToken(key: string, member: string): Promise<void>;
  getChirpGeneration(id: number): Promise<number>;
  getCachedChirp(id: number, gen: number, schemaTag: string): Promise<string | null>;
  setCachedChirp(id: number, gen: number, schemaTag: string, payloadJson: string): Promise<void>;
  getFeedListGeneration(): Promise<number>;
  getCachedFeedPage(page: number, gen: number, schemaTag: string): Promise<string | null>;
  setCachedFeedPage(page: number, gen: number, schemaTag: string, payloadJson: string): Promise<void>;
  invalidateChirpAndFeed(chirpId: number): Promise<void>;
  publishStreamEvent(seq: number): Promise<void>;
  subscribeStreamEvents(listener: (seq: number) => void): () => void;
  isTokenRevoked(tokenHash: string): Promise<boolean>;
  markTokenRevoked(tokenHash: string): Promise<void>;
  seedRevokedTokens(hashes: readonly string[]): void;
  subscribeRevocations(listener: (tokenHash: string) => void): () => void;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export async function createRedisCoordinator(redisUrl: string): Promise<EnterpriseRedisCoordinator> {
  // Initialize @netscript/kv/redis WatchableKv adapter alongside ioredis Lua/pubsub clients.
  const kv: WatchableKv = new RedisKvAdapter({ url: redisUrl, namespace: 'chirper' });
  const cmd = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
  const sub = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  const localRevokedHashes = new Set<string>();
  const streamListeners = new Set<(seq: number) => void>();
  const revocationListeners = new Set<(hash: string) => void>();

  sub.on('message', (channel: string, message: string) => {
    if (channel === STREAM_CHANNEL) {
      const seq = Number.parseInt(message, 10);
      if (Number.isFinite(seq)) {
        for (const fn of streamListeners) {
          fn(seq);
        }
      }
      return;
    }
    if (channel === REVOKED_CHANNEL) {
      const hash = message.trim();
      if (hash) {
        localRevokedHashes.add(hash);
        for (const fn of revocationListeners) {
          fn(hash);
        }
      }
    }
  });

  await sub.subscribe(STREAM_CHANNEL, REVOKED_CHANNEL);
  const existingRevoked = await cmd.smembers(REVOKED_SET_KEY);
  for (const h of existingRevoked) {
    localRevokedHashes.add(h);
  }

  const consumeQuotaTracked = async (
    request: RateLimitRequest,
  ): Promise<{ readonly decision: RateLimitDecision; readonly member: string }> => {
    request.signal?.throwIfAborted();
    const member = `${request.now}:${crypto.randomUUID()}`;
    const raw = await cmd.eval(
      LUA_SLIDING_QUOTA,
      1,
      `chirper:quota:${request.key}`,
      String(request.now),
      String(request.windowMs),
      String(request.limit),
      member,
    ) as [number | string, number | string];
    const allowed = Number(raw[0]) === 1;
    const resetAt = Math.max(request.now + 1000, Number(raw[1]) || request.now + request.windowMs);
    const decision = allowed
      ? { allowed: true, resetAt }
      : { allowed: false, resetAt, retryAt: resetAt };
    return { decision, member };
  };

  const quotaStore: RateLimitStore = {
    validate({ limit, windowMs }) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError('Quota limit must be positive integer');
      }
      if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
        throw new RangeError('Quota windowMs must be positive integer');
      }
    },
    async consume(request: RateLimitRequest): Promise<RateLimitDecision> {
      return (await consumeQuotaTracked(request)).decision;
    },
  };

  return {
    cmd,
    kv,
    quotaStore,
    consumeQuotaTracked,

    async releaseQuotaToken(key: string, member: string): Promise<void> {
      await cmd.zrem(`chirper:quota:${key}`, member).catch(() => {});
    },

    async getChirpGeneration(id: number): Promise<number> {
      const raw = await cmd.get(`chirper:chirp:gen:${id}`);
      if (raw === null) return 0;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    },

    async getCachedChirp(id: number, gen: number, schemaTag: string): Promise<string | null> {
      return await cmd.get(`chirper:cache:chirp:${schemaTag}:g${gen}:${id}`);
    },

    async setCachedChirp(
      id: number,
      gen: number,
      schemaTag: string,
      payloadJson: string,
    ): Promise<void> {
      await cmd.set(`chirper:cache:chirp:${schemaTag}:g${gen}:${id}`, payloadJson, 'EX', 60);
    },

    async getFeedListGeneration(): Promise<number> {
      const raw = await cmd.get(CACHE_LIST_GEN_KEY);
      if (raw === null) return 0;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    },

    async getCachedFeedPage(
      page: number,
      gen: number,
      schemaTag: string,
    ): Promise<string | null> {
      return await cmd.get(`chirper:cache:list:${schemaTag}:g${gen}:p${page}`);
    },

    async setCachedFeedPage(
      page: number,
      gen: number,
      schemaTag: string,
      payloadJson: string,
    ): Promise<void> {
      await cmd.set(`chirper:cache:list:${schemaTag}:g${gen}:p${page}`, payloadJson, 'EX', 60);
    },

    async invalidateChirpAndFeed(chirpId: number): Promise<void> {
      const pipeline = cmd.pipeline();
      pipeline.incr(CACHE_LIST_GEN_KEY);
      pipeline.incr(`chirper:chirp:gen:${chirpId}`);
      await pipeline.exec();
    },

    async publishStreamEvent(seq: number): Promise<void> {
      await cmd.publish(STREAM_CHANNEL, String(seq));
    },

    subscribeStreamEvents(listener: (seq: number) => void): () => void {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },

    async isTokenRevoked(tokenHash: string): Promise<boolean> {
      if (localRevokedHashes.has(tokenHash)) {
        return true;
      }
      const inRedis = await cmd.sismember(REVOKED_SET_KEY, tokenHash);
      if (inRedis === 1) {
        localRevokedHashes.add(tokenHash);
        return true;
      }
      return false;
    },

    async markTokenRevoked(tokenHash: string): Promise<void> {
      localRevokedHashes.add(tokenHash);
      const pipeline = cmd.pipeline();
      pipeline.sadd(REVOKED_SET_KEY, tokenHash);
      pipeline.publish(REVOKED_CHANNEL, tokenHash);
      await pipeline.exec();
      for (const fn of revocationListeners) {
        fn(tokenHash);
      }
    },

    seedRevokedTokens(hashes: readonly string[]): void {
      for (const h of hashes) {
        localRevokedHashes.add(h);
      }
    },

    subscribeRevocations(listener: (tokenHash: string) => void): () => void {
      revocationListeners.add(listener);
      return () => revocationListeners.delete(listener);
    },

    async ping(): Promise<boolean> {
      try {
        return (await cmd.ping()) === 'PONG';
      } catch {
        return false;
      }
    },

    async close(): Promise<void> {
      streamListeners.clear();
      revocationListeners.clear();
      await sub.quit().catch(() => sub.disconnect());
      await cmd.quit().catch(() => cmd.disconnect());
      await kv.close?.().catch(() => {});
    },
  };
}
