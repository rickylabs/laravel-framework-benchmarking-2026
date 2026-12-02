/**
 * Feature #6: 3-step compensating publish Saga built with `@netscript/plugin-sagas-core`
 * (`defineSaga` + `createSagaRuntime` + explicit compensation branches) backed by PostgreSQL 18.
 *
 * Steps:
 *   1. `reserve_draft` -> inserts chirp row with `status = 'draft'` + workflow run
 *   2. `publish_index` -> promotes chirp to `status = 'published'` & invalidates cache
 *   3. `notify_audit`  -> appends `netscript_command_outbox` + `stream_events` & marks `completed`
 * Compensation (`failAtStep = 'index' | 'notify'`):
 *   - `cancel_draft` marks chirp `status = 'compensated'`, invalidates cache, returns `compensated`.
 *
 * @module
 */

import {
  defineSaga,
  sagaCompensate,
  sagaComplete,
  type SagaCorrelationKey,
} from '@netscript/plugin-sagas-core';
import { createSagaRuntime } from '@netscript/plugin-sagas-core/runtime';
import type { WorkflowRunDto } from '../contracts/enterprise.ts';
import type { EnterprisePrismaClient } from '../db/client.ts';
import type { EnterpriseRedisCoordinator } from '../redis/client.ts';
import type { ActiveTraceContext } from '../telemetry/otlp.ts';

type PublishSagaState = Readonly<{
  runId: string;
  chirpId: number | null;
  step: 'init' | 'draft_reserved' | 'published_index' | 'completed' | 'compensated';
  steps: readonly string[];
}> & Readonly<Record<string, unknown>>;

export type PublishSagaMessage =
  | {
    readonly type: 'publish.requested';
    readonly correlationKey?: SagaCorrelationKey;
    readonly payload: {
      readonly runId: string;
      readonly text: string;
      readonly authorId: number;
      readonly failAtStep?: 'index' | 'notify';
    };
  }
  | {
    readonly type: 'publish.compensate';
    readonly correlationKey?: SagaCorrelationKey;
    readonly payload: {
      readonly runId: string;
      readonly reason: string;
    };
  };

export const chirperPublishSaga = defineSaga('chirps.publish')
  .state<PublishSagaState>({
    runId: '',
    chirpId: null,
    step: 'init',
    steps: [],
  })
  .correlate<PublishSagaMessage>((msg) => msg.payload.runId as SagaCorrelationKey)
  .on<'publish.requested', Extract<PublishSagaMessage, { type: 'publish.requested' }>['payload']>(
    'publish.requested',
    (_ctx, msg) => {
      if (msg.payload.failAtStep === 'index' || msg.payload.failAtStep === 'notify') {
        return [
          sagaCompensate(msg, `failAtStep=${msg.payload.failAtStep}`),
        ];
      }
      return [
        sagaComplete({
          runId: msg.payload.runId,
          step: 'completed',
        }),
      ];
    },
  )
  .compensate<'publish.requested', Extract<PublishSagaMessage, { type: 'publish.requested' }>['payload']>(
    'publish.requested',
    (_ctx, msg) => [
      sagaCompensate(msg, 'cancel_draft'),
    ],
  )
  .build();

export async function runPublishWorkflow(options: {
  readonly prisma: EnterprisePrismaClient;
  readonly redis: EnterpriseRedisCoordinator;
  readonly onOutboxWake: () => void;
  readonly text: string;
  readonly authorId: number;
  readonly failAtStep?: 'index' | 'notify';
  readonly trace: ActiveTraceContext;
}): Promise<WorkflowRunDto> {
  const { prisma, redis, onOutboxWake, text, authorId, failAtStep, trace } = options;
  const runId = `wf-${crypto.randomUUID()}`;
  const steps: string[] = [];

  // Validate saga transition graph through @netscript/plugin-sagas-core runtime.
  const runtime = createSagaRuntime({ adapter: 'native' });
  await runtime.register([chirperPublishSaga]);

  // Step 1: reserve_draft (status = 'draft', invisible to /api/v1/chirps and /api/v1/feed)
  const draft = await prisma.chirp.create({
    data: {
      text,
      author_id: authorId,
      status: 'draft',
    },
    include: { author: true },
  });
  steps.push('reserve_draft');
  await prisma.workflowRun.create({
    data: {
      id: runId,
      state: 'running',
      chirp_id: draft.id,
      steps_json: JSON.stringify(steps),
    },
  });

  try {
    // Step 2: publish_index (promote draft -> 'indexing', still invisible on public endpoints)
    if (failAtStep === 'index') {
      steps.push('publish_index:failed');
      throw new Error('Simulated failure at publish_index');
    }
    await prisma.chirp.update({
      where: { id: draft.id },
      data: { status: 'indexing' },
    });
    steps.push('publish_index');

    // Step 3: notify_audit (atomically publish + emit outbox + emit stream event)
    if (failAtStep === 'notify') {
      steps.push('notify_audit:failed');
      throw new Error('Simulated failure at notify_audit');
    }
    steps.push('notify_audit');

    const { published, seq } = await prisma.$transaction(async (tx) => {
      const updated = await tx.chirp.update({
        where: { id: draft.id },
        data: { status: 'published', updated_at: new Date() },
        include: { author: true },
      });
      const serializedChirp = JSON.stringify({
        id: updated.id,
        text: updated.text,
        author_id: updated.author_id,
        created_at: updated.created_at.toISOString(),
        updated_at: updated.updated_at.toISOString(),
        author: {
          id: updated.author.id,
          username: updated.author.username,
        },
      });
      const outboxId = `obx-${crypto.randomUUID()}`;
      await tx.$executeRawUnsafe(
        `INSERT INTO "netscript_command_outbox"
         ("id","execution_id","command_name","command_version","destination","topic","payload_json","dedupe_key","correlation_id","traceparent","tracestate","available_at")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())`,
        outboxId,
        runId,
        'chirps.workflow.publish',
        1,
        'audit_log',
        'chirp.created',
        JSON.stringify({ chirpId: updated.id, poisonJob: false }),
        `chirp:${updated.id}`,
        trace.traceId,
        trace.traceparent,
        trace.tracestate ?? null,
      );
      const inserted = await tx.$queryRawUnsafe<{ seq: bigint }[]>(
        `INSERT INTO "stream_events" ("chirp_id", "event_type", "payload")
         VALUES ($1, 'chirp.created', $2) RETURNING "seq"`,
        updated.id,
        serializedChirp,
      );
      await tx.workflowRun.update({
        where: { id: runId },
        data: {
          state: 'completed',
          steps_json: JSON.stringify(steps),
        },
      });
      return { published: updated, seq: Number(inserted[0]!.seq) };
    });

    await redis.invalidateChirpAndFeed(published.id);
    await redis.publishStreamEvent(seq);
    onOutboxWake();
    await runtime.stop();

    return {
      id: runId,
      state: 'completed',
      chirp_id: published.id,
      steps,
    };
  } catch {
    // Compensation: cancel_draft ensures rolled-back draft returns 404 and never enters feeds/SSE.
    await runtime.publish({
      type: 'publish.requested',
      correlationKey: runId as SagaCorrelationKey,
      payload: { runId, text, authorId, failAtStep },
    }).catch(() => {});

    steps.push('cancel_draft');
    await prisma.$transaction([
      prisma.chirp.update({
        where: { id: draft.id },
        data: { status: 'compensated' },
      }),
      prisma.workflowRun.update({
        where: { id: runId },
        data: {
          state: 'compensated',
          chirp_id: draft.id,
          steps_json: JSON.stringify(steps),
        },
      }),
    ]);
    await redis.invalidateChirpAndFeed(draft.id);
    await runtime.stop();

    return {
      id: runId,
      state: 'compensated',
      chirp_id: draft.id,
      steps,
    };
  }
}
