import type { DomainPersistence, SagaRecord } from "./types.ts";

export function createKvPersistence(
  kvPath: string,
): Promise<DomainPersistence> {
  return Deno.openKv(kvPath).then((kv) => ({
    async createOrGetInitial({ chirpId, failStep3, delayMs }) {
      const existingMap = await kv.get<string>(["s3", "by_chirp", chirpId]);
      if (existingMap.value) {
        const rec = await kv.get<SagaRecord>(["s3", "saga", existingMap.value]);
        if (rec.value) return { record: rec.value, created: false };
      }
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
      const commit = await kv.atomic()
        .check({ key: ["s3", "by_chirp", chirpId], versionstamp: null })
        .set(["s3", "by_chirp", chirpId], sagaId)
        .set(["s3", "saga", sagaId], record)
        .commit();
      if (!commit.ok) {
        const again = await kv.get<string>(["s3", "by_chirp", chirpId]);
        if (again.value) {
          const rec = await kv.get<SagaRecord>(["s3", "saga", again.value]);
          if (rec.value) return { record: rec.value, created: false };
        }
      }
      return { record, created: true };
    },
    async getSaga(sagaId) {
      const res = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      return res.value;
    },
    async listIncomplete() {
      const out: SagaRecord[] = [];
      for await (
        const entry of kv.list<SagaRecord>({ prefix: ["s3", "saga"] })
      ) {
        if (entry.value.status === "running") {
          out.push(entry.value);
        }
      }
      return out;
    },
    async incrementAttempt(sagaId) {
      const entry = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      if (!entry.value) return null;
      const updated: SagaRecord = {
        ...entry.value,
        attempts: entry.value.attempts + 1,
      };
      await kv.set(["s3", "saga", sagaId], updated);
      return updated;
    },
    async markStep1ReserveQuota(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes("reserve_quota")
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, "reserve_quota"];
      const updated: SagaRecord = { ...entry.value, stepsCompleted: steps };
      await kv.atomic()
        .set(["s3", "quota", chirpId], "reserved")
        .set(["s3", "saga", sagaId], updated)
        .commit();
      return updated;
    },
    async markStep2PersistChirp(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes("persist_chirp")
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, "persist_chirp"];
      const updated: SagaRecord = { ...entry.value, stepsCompleted: steps };
      await kv.atomic()
        .set(["s3", "chirp", chirpId], true)
        .set(["s3", "saga", sagaId], updated)
        .commit();
      return updated;
    },
    async markStep3Complete(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      if (!entry.value) return null;
      const steps = entry.value.stepsCompleted.includes("notify_audit")
        ? entry.value.stepsCompleted
        : [...entry.value.stepsCompleted, "notify_audit"];
      const updated: SagaRecord = {
        ...entry.value,
        status: "completed",
        stepsCompleted: steps,
      };
      await kv.atomic()
        .set(["s3", "audit", chirpId], true)
        .delete(["s3", "quota", chirpId])
        .set(["s3", "saga", sagaId], updated)
        .commit();
      return updated;
    },
    async markCompensated(sagaId, chirpId) {
      const entry = await kv.get<SagaRecord>(["s3", "saga", sagaId]);
      if (!entry.value) return null;
      const updated: SagaRecord = {
        ...entry.value,
        status: "compensated",
        compensatedSteps: ["release_chirp", "release_quota"],
      };
      await kv.atomic()
        .delete(["s3", "chirp", chirpId])
        .delete(["s3", "quota", chirpId])
        .delete(["s3", "audit", chirpId])
        .set(["s3", "saga", sagaId], updated)
        .commit();
      return updated;
    },
    async stats() {
      let completedSagas = 0;
      let compensatedSagas = 0;
      let runningSagas = 0;
      const runningIds = new Set<string>();
      for await (
        const entry of kv.list<SagaRecord>({ prefix: ["s3", "saga"] })
      ) {
        if (entry.value.status === "completed") completedSagas += 1;
        else if (entry.value.status === "compensated") compensatedSagas += 1;
        else if (entry.value.status === "running") {
          runningSagas += 1;
          runningIds.add(entry.value.chirpId);
        }
      }
      let reservedQuota = 0;
      let leakedQuota = 0;
      for await (const entry of kv.list<string>({ prefix: ["s3", "quota"] })) {
        reservedQuota += 1;
        const chirpId = String(entry.key[2]);
        if (!runningIds.has(chirpId)) leakedQuota += 1;
      }
      let activeChirps = 0;
      for await (const _ of kv.list({ prefix: ["s3", "chirp"] })) {
        activeChirps += 1;
      }
      let auditRecords = 0;
      for await (const _ of kv.list({ prefix: ["s3", "audit"] })) {
        auditRecords += 1;
      }
      return {
        completedSagas,
        compensatedSagas,
        runningSagas,
        reservedQuota,
        activeChirps,
        auditRecords,
        leakedQuota,
      };
    },
    close() {
      kv.close();
      return Promise.resolve();
    },
  }));
}
