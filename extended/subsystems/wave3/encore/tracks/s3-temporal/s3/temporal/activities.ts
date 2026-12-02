import { ApplicationFailure } from "@temporalio/common";
import { db } from "../db.js";

export async function reserveQuota(input: {
  sagaId: string;
  chirpId: string;
}): Promise<void> {
  const stepsJson = JSON.stringify(["reserve_quota"]);
  await using tx = await db.begin();
  await tx.exec`
    UPDATE saga_runs
    SET attempts = attempts + 1,
        steps_completed = (${stepsJson}::text)::jsonb
    WHERE saga_id = ${input.sagaId}
  `;
  await tx.exec`
    INSERT INTO saga_quota_reservations (chirp_id, saga_id, status)
    VALUES (${input.chirpId}, ${input.sagaId}, 'reserved')
    ON CONFLICT (chirp_id) DO NOTHING
  `;
  await tx.commit();
}

export async function persistChirp(input: {
  sagaId: string;
  chirpId: string;
}): Promise<void> {
  const stepsJson = JSON.stringify(["reserve_quota", "persist_chirp"]);
  await using tx = await db.begin();
  await tx.exec`
    INSERT INTO saga_chirps (chirp_id, saga_id, active)
    VALUES (${input.chirpId}, ${input.sagaId}, TRUE)
    ON CONFLICT (chirp_id) DO NOTHING
  `;
  await tx.exec`
    UPDATE saga_runs
    SET steps_completed = (${stepsJson}::text)::jsonb
    WHERE saga_id = ${input.sagaId}
  `;
  await tx.commit();
}

export async function notifyAudit(input: {
  sagaId: string;
  chirpId: string;
  failStep3: boolean;
}): Promise<void> {
  if (input.failStep3) {
    throw ApplicationFailure.nonRetryable("Simulated step 3 audit failure");
  }
  const stepsJson = JSON.stringify([
    "reserve_quota",
    "persist_chirp",
    "notify_audit",
  ]);
  await using tx = await db.begin();
  await tx.exec`
    INSERT INTO saga_audits (chirp_id, saga_id)
    VALUES (${input.chirpId}, ${input.sagaId})
    ON CONFLICT (chirp_id) DO NOTHING
  `;
  await tx.exec`
    UPDATE saga_quota_reservations
    SET status = 'consumed'
    WHERE chirp_id = ${input.chirpId}
  `;
  await tx.exec`
    UPDATE saga_runs
    SET status = 'completed',
        steps_completed = (${stepsJson}::text)::jsonb
    WHERE saga_id = ${input.sagaId}
  `;
  await tx.commit();
}

export async function compensateSaga(input: {
  sagaId: string;
  chirpId: string;
}): Promise<void> {
  const compJson = JSON.stringify(["release_chirp", "release_quota"]);
  await using tx = await db.begin();
  await tx.exec`
    UPDATE saga_chirps
    SET active = FALSE
    WHERE chirp_id = ${input.chirpId}
  `;
  await tx.exec`
    UPDATE saga_quota_reservations
    SET status = 'released'
    WHERE chirp_id = ${input.chirpId}
  `;
  await tx.exec`
    UPDATE saga_runs
    SET status = 'compensated',
        compensated_steps = (${compJson}::text)::jsonb
    WHERE saga_id = ${input.sagaId}
  `;
  await tx.commit();
}
