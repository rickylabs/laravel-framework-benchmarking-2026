import { ApplicationFailure } from "@temporalio/common";
import { invalidateChirpAndListCache, notifyStreamEvent } from "../../shared/redis.js";
import { withConsumerSpan } from "../../shared/telemetry.js";
import { db, mapChirpRow, type ChirpJoinRow } from "../db.js";
import { notifyLocalSseClients } from "../sse.js";

export async function reserveDraft(params: {
  text: string;
  authorId: number;
}): Promise<number> {
  const row = await db.queryRow<{ id: number | bigint }>`
    INSERT INTO chirps (text, author_id, status)
    VALUES (${params.text}, ${params.authorId}, 'draft')
    RETURNING id
  `;
  if (!row) {
    throw new Error("Failed to insert draft chirp.");
  }
  return Number(row.id);
}

export async function publishIndex(params: {
  chirpId: number;
  failAtStep?: "index" | "notify";
}): Promise<void> {
  if (params.failAtStep === "index") {
    throw ApplicationFailure.nonRetryable(
      "Simulated publish_index failure",
      "SimulatedIndexFailure",
    );
  }
  await db.exec`
    UPDATE chirps
    SET status = 'indexing', updated_at = NOW()
    WHERE id = ${params.chirpId}
  `;
}

export async function notifyAudit(params: {
  chirpId: number;
  failAtStep?: "index" | "notify";
  traceId: string;
  traceparent?: string;
}): Promise<void> {
  if (params.failAtStep === "notify") {
    throw ApplicationFailure.nonRetryable(
      "Simulated notify_audit failure",
      "SimulatedNotifyFailure",
    );
  }

  await withConsumerSpan(
    "workflow.notify_audit",
    params.traceparent,
    {
      "workflow.step": "notify_audit",
      "chirp.id": params.chirpId,
    },
    async (spanTraceId) => {
      const effectiveTraceId = params.traceId || spanTraceId;
      await using tx = await db.begin();
      const updated = await tx.queryRow<ChirpJoinRow>`
        UPDATE chirps c
        SET status = 'published', updated_at = NOW()
        FROM authors a
        WHERE c.id = ${params.chirpId}
          AND a.id = c.author_id
        RETURNING
          c.id,
          c.text,
          c.author_id,
          c.created_at,
          c.updated_at,
          (to_jsonb(c) ->> 'tags') AS tags,
          a.username AS author_username
      `;
      if (!updated) {
        throw new Error(`Chirp ${params.chirpId} not found during notifyAudit.`);
      }
      const dto = mapChirpRow(updated);

      await tx.exec`
        INSERT INTO outbox_events (chirp_id, event_type, payload, status, attempts, trace_id)
        VALUES (${params.chirpId}, 'chirp.created', ${JSON.stringify({ chirpId: params.chirpId, traceId: effectiveTraceId, traceparent: params.traceparent })}::jsonb, 'processed', 1, ${effectiveTraceId})
      `;
      const streamRow = await tx.queryRow<{ seq: number | bigint }>`
        INSERT INTO stream_events (chirp_id, event_type, payload)
        VALUES (${params.chirpId}, 'chirp.created', ${JSON.stringify(dto)}::jsonb)
        RETURNING seq
      `;
      await tx.exec`
        INSERT INTO audit_log (chirp_id, status, trace_id, attempts)
        VALUES (${params.chirpId}, 'processed', ${effectiveTraceId}, 1)
        ON CONFLICT (chirp_id) DO NOTHING
      `;
      await tx.commit();

      await invalidateChirpAndListCache(params.chirpId);
      if (streamRow) {
        await notifyStreamEvent(Number(streamRow.seq));
        notifyLocalSseClients();
      }
    },
  );
}

export async function cancelDraft(params: { chirpId: number }): Promise<void> {
  await db.exec`
    UPDATE chirps
    SET status = 'compensated', updated_at = NOW()
    WHERE id = ${params.chirpId}
  `;
  await invalidateChirpAndListCache(params.chirpId);
}

export async function recordWorkflowState(params: {
  runId: string;
  state: string;
  chirpId: number | null;
  steps: string[];
  error: string | null;
}): Promise<void> {
  await db.exec`
    INSERT INTO workflow_runs (id, state, chirp_id, steps, error, updated_at)
    VALUES (${params.runId}, ${params.state}, ${params.chirpId}, ${JSON.stringify(params.steps)}::jsonb, ${params.error}, NOW())
    ON CONFLICT (id) DO UPDATE
    SET state = EXCLUDED.state,
        chirp_id = EXCLUDED.chirp_id,
        steps = EXCLUDED.steps,
        error = EXCLUDED.error,
        updated_at = NOW()
  `;
}
