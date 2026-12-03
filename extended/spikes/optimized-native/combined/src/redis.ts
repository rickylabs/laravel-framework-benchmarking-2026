import { Redis } from 'ioredis';

const CACHE_LIST_GEN_KEY = 'chirper:cache:list_gen';
const REVOKED_SET_KEY = 'chirper:revoked:set';
const REVOKED_CHANNEL = 'chirper:revoked';
const STREAM_CHANNEL = 'chirper:stream:chirps';

const LUA_GET_VERSIONED = `
local gen = redis.call('GET', KEYS[1]) or '1'
local val = redis.call('GET', ARGV[1] .. gen .. ARGV[2])
if val then
  return {gen, val}
end
return {gen, false}
`;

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

export interface EnterpriseRedis extends Record<string, unknown> {
  getFeedPageVersioned(page: number): Promise<{ gen: string; cached: string | null }>;
  setFeedPageVersioned(page: number, gen: string, payloadJson: string): Promise<void>;
  getChirpVersioned(id: number): Promise<{ gen: string; cached: string | null }>;
  setChirpVersioned(id: number, gen: string, payloadJson: string): Promise<void>;
  invalidateChirpAndFeed(chirpId: number): Promise<void>;
  consumeQuota(principal: string, limit: number, windowMs: number, member: string): Promise<{ allowed: boolean; resetAt: number }>;
  releaseQuota(principal: string, member: string): Promise<void>;
  publishStreamSeq(seq: number): Promise<void>;
  getRevokedSetMembers(): Promise<string[]>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export async function createEnterpriseRedis(
  redisUrl: string,
  onRevoke?: (tok: string) => void,
): Promise<EnterpriseRedis> {
  const cmd = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
  const sub = onRevoke
    ? new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false })
    : null;

  cmd.defineCommand('getVersionedCache', { numberOfKeys: 1, lua: LUA_GET_VERSIONED });
  cmd.defineCommand('consumeSlidingQuota', { numberOfKeys: 1, lua: LUA_SLIDING_QUOTA });

  type CmdWithLua = Redis & {
    getVersionedCache(genKey: string, prefix: string, suffix: string): Promise<[string, string | null]>;
    consumeSlidingQuota(key: string, now: number, windowMs: number, limit: number, member: string): Promise<[number, number]>;
  };
  const luaCmd = cmd as CmdWithLua;

  if (sub && onRevoke) {
    sub.on('message', (channel: string, message: string) => {
      if (channel === REVOKED_CHANNEL && message.trim()) {
        onRevoke(message.trim());
      }
    });
    await sub.subscribe(REVOKED_CHANNEL);
  }

  // Ensure connection is live
  await cmd.ping();

  return {
    async getFeedPageVersioned(page: number) {
      const [gen, val] = await luaCmd.getVersionedCache(
        CACHE_LIST_GEN_KEY,
        'chirper:cache:feed:g',
        `:p${page}:v1`,
      );
      return { gen: String(gen ?? '1'), cached: typeof val === 'string' ? val : null };
    },
    async setFeedPageVersioned(page: number, gen: string, payloadJson: string) {
      await cmd.set(`chirper:cache:feed:g${gen}:p${page}:v1`, payloadJson, 'EX', 60);
    },
    async getChirpVersioned(id: number) {
      const [gen, val] = await luaCmd.getVersionedCache(
        `chirper:chirp:gen:${id}`,
        `chirper:cache:chirp:${id}:g`,
        ':v1',
      );
      return { gen: String(gen ?? '1'), cached: typeof val === 'string' ? val : null };
    },
    async setChirpVersioned(id: number, gen: string, payloadJson: string) {
      await cmd.set(`chirper:cache:chirp:${id}:g${gen}:v1`, payloadJson, 'EX', 60);
    },
    async invalidateChirpAndFeed(chirpId: number) {
      await cmd.pipeline()
        .incr(CACHE_LIST_GEN_KEY)
        .incr(`chirper:chirp:gen:${chirpId}`)
        .exec();
    },
    async consumeQuota(principal: string, limit: number, windowMs: number, member: string) {
      const [ok, resetAt] = await luaCmd.consumeSlidingQuota(
        `chirper:quota:${principal}`,
        Date.now(),
        windowMs,
        limit,
        member,
      );
      return { allowed: Number(ok) === 1, resetAt: Number(resetAt) };
    },
    async releaseQuota(principal: string, member: string) {
      await cmd.zrem(`chirper:quota:${principal}`, member);
    },
    async publishStreamSeq(seq: number) {
      await cmd.publish(STREAM_CHANNEL, String(seq));
    },
    async getRevokedSetMembers() {
      return await cmd.smembers(REVOKED_SET_KEY);
    },
    async ping() {
      return (await cmd.ping()) === 'PONG';
    },
    async close() {
      if (sub) await sub.quit().catch(() => {});
      await cmd.quit().catch(() => {});
    },
  };
}
