import type { Redis } from "ioredis";
import type {
  SagaCorrelationIndexEntry,
  SagaCorrelationKey,
  SagaId,
  SagaInstanceId,
  SagaState,
  SagaStateEnvelope,
  SagaStoreWriteOptions,
  SagaTransitionCommitRequest,
  SagaTransitionCommitResult,
  SagaTransitionRecord,
  SagaTransitionStore,
} from "@netscript/plugin-sagas-core/ports";
import type { DomainPersistence, SagaRecord } from "./types.ts";

const COMMIT_LUA = `
local stateKey = KEYS[1]
local corrKey = KEYS[2]
local histKey = KEYS[3]
local appliedKey = KEYS[4]

local expectedVer = tonumber(ARGV[1])
local nextVer = ARGV[2]
local envelopeJson = ARGV[3]
local instanceId = ARGV[4]
local recordJson = ARGV[5]
local appliedHash = ARGV[6]

if appliedHash ~= "" then
  local added = redis.call("HSETNX", appliedKey, appliedHash, "1")
  if added == 0 then
    return 0
  end
end

local curVer = redis.call("HGET", stateKey, "version")
if expectedVer == 0 then
  if curVer ~= false then
    return -1
  end
else
  if tonumber(curVer) ~= expectedVer then
    return -1
  end
end

redis.call("HSET", stateKey, "version", nextVer, "envelope", envelopeJson)
redis.call("SET", corrKey, instanceId)
redis.call("RPUSH", histKey, recordJson)
return 1
`;

export class RedisSagaTransitionStore implements SagaTransitionStore {
  readonly id = "redis-saga-transition-store";
  readonly transitionCommitCapabilities = Object.freeze({
    transitionOutbox: "unsupported" as const,
    optimisticVersion: true as const,
    replay: "same_commit" as const,
  });

  constructor(private readonly redis: Redis, private readonly prefix = "saga:rt:") {}

  async hasAppliedTransition(
    instanceId: SagaInstanceId,
    keyHash: string,
  ): Promise<boolean> {
    const exists = await this.redis.hexists(
      `${this.prefix}applied:${instanceId}`,
      keyHash,
    );
    return exists === 1;
  }

  async commitTransition(
    request: SagaTransitionCommitRequest,
  ): Promise<SagaTransitionCommitResult> {
    if (request.commands.length > 0) {
      throw new TypeError("RedisSagaTransitionStore does not support command outbox.");
    }
    const instanceId = request.envelope.metadata.instanceId;
    const stateKey = `${this.prefix}state:${instanceId}`;
    const corrKey = `${this.prefix}corr:${request.correlation.sagaId}:${request.correlation.correlationKey}`;
    const histKey = `${this.prefix}hist:${instanceId}`;
    const appliedKey = `${this.prefix}applied:${instanceId}`;

    const envelopeWire = JSON.stringify(request.envelope);
    const recordWire = JSON.stringify(request.record);

    const res = await this.redis.eval(
      COMMIT_LUA,
      4,
      stateKey,
      corrKey,
      histKey,
      appliedKey,
      String(request.expectedVersion),
      String(request.envelope.metadata.version),
      envelopeWire,
      instanceId,
      recordWire,
      request.appliedKeyHash ?? "",
    );

    if (res === 0) return { committed: false };
    if (res === -1) throw new Error("Atomic Redis saga version mismatch.");
    return { committed: true };
  }

  async load<TState extends SagaState>(
    instanceId: SagaInstanceId,
  ): Promise<SagaStateEnvelope<TState> | undefined> {
    const raw = await this.redis.hget(`${this.prefix}state:${instanceId}`, "envelope");
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as SagaStateEnvelope<TState> & {
      metadata: { createdAt: string; updatedAt: string; completedAt?: string };
    };
    return {
      ...parsed,
      metadata: {
        ...parsed.metadata,
        createdAt: new Date(parsed.metadata.createdAt),
        updatedAt: new Date(parsed.metadata.updatedAt),
        ...(parsed.metadata.completedAt
          ? { completedAt: new Date(parsed.metadata.completedAt) }
          : {}),
      },
    };
  }

  async save<TState extends SagaState>(
    envelope: SagaStateEnvelope<TState>,
    _options?: SagaStoreWriteOptions,
  ): Promise<void> {
    await this.redis.hset(
      `${this.prefix}state:${envelope.metadata.instanceId}`,
      "version",
      String(envelope.metadata.version),
      "envelope",
      JSON.stringify(envelope),
    );
  }

  async appendTransition<TState extends SagaState>(
    instanceId: SagaInstanceId,
    record: SagaTransitionRecord<TState>,
  ): Promise<void> {
    await this.redis.rpush(
      `${this.prefix}hist:${instanceId}`,
      JSON.stringify(record),
    );
  }

  async findByCorrelation(
    sagaId: SagaId,
    correlationKey: SagaCorrelationKey,
  ): Promise<SagaInstanceId | undefined> {
    const val = await this.redis.get(
      `${this.prefix}corr:${sagaId}:${correlationKey}`,
    );
    return (val ?? undefined) as SagaInstanceId | undefined;
  }

  async saveCorrelation(entry: SagaCorrelationIndexEntry): Promise<void> {
    await this.redis.set(
      `${this.prefix}corr:${entry.sagaId}:${entry.correlationKey}`,
      entry.instanceId,
    );
  }

  async delete(instanceId: SagaInstanceId): Promise<void> {
    await this.redis.del(
      `${this.prefix}state:${instanceId}`,
      `${this.prefix}hist:${instanceId}`,
      `${this.prefix}applied:${instanceId}`,
    );
  }
}

export function createRedisPersistence(redis: Redis): DomainPersistence {
  const SAGA_KEY = (id: string) => `s3:saga:${id}`;
  const CHIRP_MAP_KEY = (chirpId: string) => `s3:by_chirp:${chirpId}`;
  const SET_SAGAS = "s3:sagas:ids";
  const SET_QUOTA = "s3:quota:chirps";
  const SET_CHIRPS = "s3:chirps:active";
  const SET_AUDITS = "s3:audits:all";

  return {
    async createOrGetInitial({ chirpId, failStep3, delayMs }) {
      const sagaId = `saga-${chirpId}`;
      const record: SagaRecord = {
        sagaId,
        chirpId,
        status: "running",
        failStep3,
        delayMs,
        stepsCompleted: [],
        compensatedSteps: [],
        attempts: 1,
      };
      const setOk = await redis.setnx(CHIRP_MAP_KEY(chirpId), sagaId);
      if (setOk === 1) {
        await redis.multi()
          .set(SAGA_KEY(sagaId), JSON.stringify(record))
          .sadd(SET_SAGAS, sagaId)
          .exec();
        return { record, created: true };
      }
      const existingId = await redis.get(CHIRP_MAP_KEY(chirpId));
      const raw = existingId ? await redis.get(SAGA_KEY(existingId)) : null;
      return {
        record: raw ? (JSON.parse(raw) as SagaRecord) : record,
        created: false,
      };
    },
    async getSaga(sagaId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      return raw ? (JSON.parse(raw) as SagaRecord) : null;
    },
    async listIncomplete() {
      const ids = await redis.smembers(SET_SAGAS);
      if (ids.length === 0) return [];
      const raws = await redis.mget(ids.map(SAGA_KEY));
      const out: SagaRecord[] = [];
      for (const raw of raws) {
        if (!raw) continue;
        const rec = JSON.parse(raw) as SagaRecord;
        if (rec.status === "running") out.push(rec);
      }
      return out;
    },
    async incrementAttempt(sagaId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      if (!raw) return null;
      const rec = JSON.parse(raw) as SagaRecord;
      const updated: SagaRecord = { ...rec, attempts: rec.attempts + 1 };
      await redis.set(SAGA_KEY(sagaId), JSON.stringify(updated));
      return updated;
    },
    async markStep1ReserveQuota(sagaId, chirpId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      if (!raw) return null;
      const rec = JSON.parse(raw) as SagaRecord;
      const steps = rec.stepsCompleted.includes("reserve_quota")
        ? rec.stepsCompleted
        : [...rec.stepsCompleted, "reserve_quota"];
      const updated: SagaRecord = { ...rec, stepsCompleted: steps };
      await redis.multi()
        .sadd(SET_QUOTA, chirpId)
        .set(SAGA_KEY(sagaId), JSON.stringify(updated))
        .exec();
      return updated;
    },
    async markStep2PersistChirp(sagaId, chirpId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      if (!raw) return null;
      const rec = JSON.parse(raw) as SagaRecord;
      const steps = rec.stepsCompleted.includes("persist_chirp")
        ? rec.stepsCompleted
        : [...rec.stepsCompleted, "persist_chirp"];
      const updated: SagaRecord = { ...rec, stepsCompleted: steps };
      await redis.multi()
        .sadd(SET_CHIRPS, chirpId)
        .set(SAGA_KEY(sagaId), JSON.stringify(updated))
        .exec();
      return updated;
    },
    async markStep3Complete(sagaId, chirpId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      if (!raw) return null;
      const rec = JSON.parse(raw) as SagaRecord;
      const steps = rec.stepsCompleted.includes("notify_audit")
        ? rec.stepsCompleted
        : [...rec.stepsCompleted, "notify_audit"];
      const updated: SagaRecord = {
        ...rec,
        status: "completed",
        stepsCompleted: steps,
      };
      await redis.multi()
        .sadd(SET_AUDITS, chirpId)
        .srem(SET_QUOTA, chirpId)
        .set(SAGA_KEY(sagaId), JSON.stringify(updated))
        .exec();
      return updated;
    },
    async markCompensated(sagaId, chirpId) {
      const raw = await redis.get(SAGA_KEY(sagaId));
      if (!raw) return null;
      const rec = JSON.parse(raw) as SagaRecord;
      const updated: SagaRecord = {
        ...rec,
        status: "compensated",
        compensatedSteps: ["release_chirp", "release_quota"],
      };
      await redis.multi()
        .srem(SET_CHIRPS, chirpId)
        .srem(SET_QUOTA, chirpId)
        .srem(SET_AUDITS, chirpId)
        .set(SAGA_KEY(sagaId), JSON.stringify(updated))
        .exec();
      return updated;
    },
    async stats() {
      const [ids, quotaChirps, activeChirps, auditRecords] = await Promise.all([
        redis.smembers(SET_SAGAS),
        redis.smembers(SET_QUOTA),
        redis.scard(SET_CHIRPS),
        redis.scard(SET_AUDITS),
      ]);
      let completedSagas = 0;
      let compensatedSagas = 0;
      let runningSagas = 0;
      const runningChirps = new Set<string>();
      if (ids.length > 0) {
        const raws = await redis.mget(ids.map(SAGA_KEY));
        for (const raw of raws) {
          if (!raw) continue;
          const rec = JSON.parse(raw) as SagaRecord;
          if (rec.status === "completed") completedSagas++;
          else if (rec.status === "compensated") compensatedSagas++;
          else if (rec.status === "running") {
            runningSagas++;
            runningChirps.add(rec.chirpId);
          }
        }
      }
      let leakedQuota = 0;
      for (const c of quotaChirps) {
        if (!runningChirps.has(c)) leakedQuota++;
      }
      return {
        completedSagas,
        compensatedSagas,
        runningSagas,
        reservedQuota: quotaChirps.length,
        activeChirps,
        auditRecords,
        leakedQuota,
      };
    },
    async close() {
      await redis.quit();
    },
  };
}
