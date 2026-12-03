import { assertEquals } from '@std/assert';
import { SingleCtePgSagaStore } from '../src/single-cte-pg-store.ts';
import { PgListenNotifyTransport } from '../src/transports/pg-listen-notify-transport.ts';
import { RedisStreamsTransport } from '../src/transports/redis-streams-transport.ts';
import { GarnetLuaTransport } from '../src/transports/garnet-lua-transport.ts';
import type { SagaCorrelationKey, SagaId, SagaInstanceId, SagaMessageId } from '@netscript/plugin-sagas-core';
import type { SagaStateEnvelope, SagaTransitionRecord } from '@netscript/plugin-sagas-core/domain';
import type { StoredCommandOutbox } from '@netscript/plugin-sagas-core/ports';

const DATABASE_URL = Deno.env.get('DATABASE_URL');
const REDIS_URL = Deno.env.get('REDIS_URL');
const GARNET_URL = Deno.env.get('GARNET_URL');

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

Deno.test({
  name: 'SingleCtePgSagaStore: SagaTransitionStore commitTransition + idempotency + #2543 outbox + S3 CTEs',
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const store = SingleCtePgSagaStore.fromUrl(DATABASE_URL!, 8);
    try {
      await store.ensureSchema();
      const instanceId = `inst-${crypto.randomUUID()}` as SagaInstanceId;
      const sagaId = 'test-saga' as SagaId;
      const corrKey = `corr-${crypto.randomUUID()}` as SagaCorrelationKey;
      const now = new Date();

      const env1: SagaStateEnvelope<{ count: number }> = {
        metadata: {
          instanceId,
          sagaId,
          version: 1,
          status: 'running',
          durability: 't1',
          createdAt: now,
          updatedAt: now,
        },
        state: { count: 1 },
      };
      const rec1: SagaTransitionRecord<{ count: number }> = {
        version: 1,
        transition: {
          instanceId,
          sagaId,
          fromVersion: 0,
          toVersion: 1,
          messageId: 'm1' as SagaMessageId,
          messageType: 'Started',
          timestamp: now,
          previousState: { count: 0 },
          nextState: { count: 1 },
          effects: [],
        } as unknown as SagaTransitionRecord<{ count: number }>['transition'],
      };
      const cmd: StoredCommandOutbox = {
        id: `cmd-${crypto.randomUUID()}`,
        executionId: instanceId,
        commandName: 'notify',
        commandVersion: 1,
        destination: 'chirp.steps',
        topic: 'chirp.steps',
        payloadJson: JSON.stringify({ hello: 'world' }),
        dedupeKey: `dedupe-${instanceId}`,
        correlationId: instanceId,
        availableAt: new Date(Date.now() - 2000),
      };

      const first = await store.commitTransition({
        expectedVersion: 0,
        envelope: env1,
        correlation: { sagaId, correlationKey: corrKey, instanceId },
        record: rec1,
        commands: [cmd],
        appliedKeyHash: 'k1',
      });
      assertEquals(first.committed, true);

      const dup = await store.commitTransition({
        expectedVersion: 0,
        envelope: env1,
        correlation: { sagaId, correlationKey: corrKey, instanceId },
        record: rec1,
        commands: [cmd],
        appliedKeyHash: 'k1',
      });
      assertEquals(dup.committed, false);

      const loaded = await store.load<{ count: number }>(instanceId);
      assertEquals(loaded?.state.count, 1);
      assertEquals(await store.findByCorrelation(sagaId, corrKey), instanceId);

      // Verify happy path + compensation S3 CTEs leave 0 leaked quota
      const cOk = `c-ok-${crypto.randomUUID().slice(0, 8)}`;
      const cFail = `c-fail-${crypto.randomUUID().slice(0, 8)}`;

      await store.initChirpSagaCte({
        chirpId: cOk,
        failStep3: false,
        delayMs: 0,
        step1OutboxId: `saga-${cOk}:step1`,
        step1Topic: 'chirp.steps',
        step1Payload: { chirpId: cOk },
        originReplica: 'test-1',
      });
      await store.step1ReserveQuotaCte({
        sagaId: `saga-${cOk}`,
        chirpId: cOk,
        prevOutboxId: `saga-${cOk}:step1`,
        nextOutboxId: `saga-${cOk}:step2`,
        nextTopic: 'chirp.steps',
        nextPayload: { chirpId: cOk },
        replicaId: 'test-1',
      });
      await store.step2PersistChirpCte({
        sagaId: `saga-${cOk}`,
        chirpId: cOk,
        delayMs: 0,
        prevOutboxId: `saga-${cOk}:step2`,
        nextOutboxId: `saga-${cOk}:step3`,
        nextTopic: 'chirp.steps',
        nextPayload: { chirpId: cOk },
        replicaId: 'test-1',
      });
      const doneOk = await store.step3CompleteOrCompensateCte({
        sagaId: `saga-${cOk}`,
        chirpId: cOk,
        failStep3: false,
        prevOutboxId: `saga-${cOk}:step3`,
        replicaId: 'test-1',
      });
      assertEquals(doneOk.applied, true);
      assertEquals(doneOk.record?.status, 'completed');

      await store.initChirpSagaCte({
        chirpId: cFail,
        failStep3: true,
        delayMs: 0,
        step1OutboxId: `saga-${cFail}:step1`,
        step1Topic: 'chirp.steps',
        step1Payload: { chirpId: cFail },
        originReplica: 'test-1',
      });
      await store.step1ReserveQuotaCte({
        sagaId: `saga-${cFail}`,
        chirpId: cFail,
        prevOutboxId: `saga-${cFail}:step1`,
        nextOutboxId: `saga-${cFail}:step2`,
        nextTopic: 'chirp.steps',
        nextPayload: { chirpId: cFail },
        replicaId: 'test-1',
      });
      await store.step2PersistChirpCte({
        sagaId: `saga-${cFail}`,
        chirpId: cFail,
        delayMs: 0,
        prevOutboxId: `saga-${cFail}:step2`,
        nextOutboxId: `saga-${cFail}:step3`,
        nextTopic: 'chirp.steps',
        nextPayload: { chirpId: cFail },
        replicaId: 'test-1',
      });
      const doneFail = await store.step3CompleteOrCompensateCte({
        sagaId: `saga-${cFail}`,
        chirpId: cFail,
        failStep3: true,
        prevOutboxId: `saga-${cFail}:step3`,
        replicaId: 'test-1',
      });
      assertEquals(doneFail.applied, true);
      assertEquals(doneFail.record?.status, 'compensated');
      assertEquals(doneFail.record?.compensatedSteps, ['release_chirp', 'release_quota']);

      const stats = await store.stats();
      assertEquals(stats.leakedQuota, 0);
      assertEquals(stats.reservedQuota, 0);
      assertEquals(stats.completedSagas >= 1, true);
      assertEquals(stats.compensatedSagas >= 1, true);
    } finally {
      await store.close();
    }
  },
});

Deno.test({
  name: 'PgListenNotifyTransport: LISTEN/NOTIFY + delayed + crashed lease reclaim',
  ignore: !DATABASE_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const store = SingleCtePgSagaStore.fromUrl(DATABASE_URL!, 8);
    const topic = `pg.test.${crypto.randomUUID().slice(0, 8)}`;
    const t1 = new PgListenNotifyTransport({
      pool: store.pool,
      databaseUrl: DATABASE_URL!,
      consumerId: 'pg-c1',
      concurrency: 1,
      claimBatchSize: 1,
      leaseMs: 250,
      sweepIntervalMs: 50,
    });
    const t2 = new PgListenNotifyTransport({
      pool: store.pool,
      databaseUrl: DATABASE_URL!,
      consumerId: 'pg-c2',
      leaseMs: 250,
      sweepIntervalMs: 50,
    });
    const gateT1 = { release: () => {} };
    try {
      await t1.start();
      await t2.start();
      const got: Array<{ id: string; attempt: number; at: number }> = [];
      let dropOnce = true;

      // Subscribe t2 only after t1 has grabbed 'crash-lease' unacked (concurrency=1 keeps t1 busy)
      let t1Grabbed = false;
      await t1.subscribe(topic, async (msg, ack) => {
        if (dropOnce && msg.message.type === 'crash-lease') {
          dropOnce = false;
          t1Grabbed = true;
          await new Promise<void>((resolve) => {
            gateT1.release = resolve;
          });
          return;
        }
        got.push({ id: String(msg.message.id ?? ''), attempt: msg.deliveryAttempt ?? 1, at: Date.now() });
        await ack.ack();
      });

      await t1.publish(topic, { id: 'm-imm' as SagaMessageId, type: 'imm', payload: { ok: 1 } });
      await t1.publishDelayed(topic, { id: 'm-delay' as SagaMessageId, type: 'delayed', payload: { ok: 2 } }, 150);

      await waitFor(() => Promise.resolve(got.length >= 2 ? true : null));
      assertEquals(got.some((x) => x.id === 'm-imm'), true);
      assertEquals(got.some((x) => x.id === 'm-delay'), true);

      const t2Got: number[] = [];
      await t1.publish(topic, { id: 'm-crash' as SagaMessageId, type: 'crash-lease', payload: { ok: 3 } });
      await waitFor(() => Promise.resolve(t1Grabbed ? true : null));
      await t2.subscribe(topic, async (msg, ack) => {
        if (msg.message.type === 'crash-lease') {
          t2Got.push(msg.deliveryAttempt ?? 1);
        }
        await ack.ack();
      });
      const reclaimedAttempt = await waitFor(() => Promise.resolve(t2Got[0] ?? null), 4000);
      assertEquals(reclaimedAttempt, 2);
      assertEquals(t2.reclaimedCount >= 1, true);
    } finally {
      gateT1.release();
      await t1.stop().catch(() => {});
      await t2.stop().catch(() => {});
      await store.close();
    }
  },
});

Deno.test({
  name: 'RedisStreamsTransport: XREADGROUP + ZSET delayed + fast XAUTOCLAIM reclaim',
  ignore: !REDIS_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const prefix = `rst-${crypto.randomUUID().slice(0, 8)}:`;
    const topic = 'steps';
    const c1 = new RedisStreamsTransport({
      redisUrl: REDIS_URL!,
      keyPrefix: prefix,
      consumerName: 'c1',
      minIdleTimeMs: 250,
      reclaimIntervalMs: 60,
      delayedPollMs: 20,
    });
    const c2 = new RedisStreamsTransport({
      redisUrl: REDIS_URL!,
      keyPrefix: prefix,
      consumerName: 'c2',
      minIdleTimeMs: 250,
      reclaimIntervalMs: 60,
      delayedPollMs: 20,
    });
    try {
      await c1.start();
      await c2.start();
      const delivered: string[] = [];
      await c1.subscribe(topic, async (msg, ack) => {
        if (msg.message.type === 'unacked') {
          // Simulate hung/crashed c1 leaving PEL unacked past minIdleTimeMs=250ms
          await new Promise((r) => setTimeout(r, 800));
          return;
        }
        delivered.push(`c1:${msg.message.type}`);
        await ack.ack();
      });

      await c1.publish(topic, { id: 'r1' as SagaMessageId, type: 'fast', payload: {} });
      await c1.publishDelayed(topic, { id: 'r2' as SagaMessageId, type: 'delayed', payload: {} }, 140);
      await waitFor(() => Promise.resolve(delivered.length >= 2 ? true : null));

      const reclaimed: number[] = [];
      await c2.subscribe(topic, async (msg, ack) => {
        if (msg.message.type === 'unacked') {
          reclaimed.push(msg.deliveryAttempt ?? 1);
        }
        await ack.ack();
      });
      await c1.publish(topic, { id: 'r3' as SagaMessageId, type: 'unacked', payload: {} });
      const attempt = await waitFor(() => Promise.resolve(reclaimed[0] ?? null), 4000);
      assertEquals(attempt >= 2, true);
      assertEquals(c2.reclaimedCount >= 1, true);
    } finally {
      await c1.stop().catch(() => {});
      await c2.stop().catch(() => {});
    }
  },
});

Deno.test({
  name: 'GarnetLuaTransport: atomic Lua scripts active (fallbackUsed=false) + delayed + N9-free ZSET reclaim',
  ignore: !GARNET_URL,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const prefix = `glt-${crypto.randomUUID().slice(0, 8)}:`;
    const topic = 'steps';
    const g1 = new GarnetLuaTransport({
      garnetUrl: GARNET_URL!,
      keyPrefix: prefix,
      consumerId: 'g1',
      concurrency: 1,
      claimBatchSize: 1,
      leaseMs: 250,
      reclaimIntervalMs: 60,
      delayedPollMs: 20,
    });
    const g2 = new GarnetLuaTransport({
      garnetUrl: GARNET_URL!,
      keyPrefix: prefix,
      consumerId: 'g2',
      leaseMs: 250,
      reclaimIntervalMs: 60,
      delayedPollMs: 20,
    });
    const gateG1 = { release: () => {} };
    try {
      await g1.start();
      await g2.start();
      assertEquals(g1.fallbackUsed, false);

      const seen: string[] = [];
      let g1Grabbed = false;
      await g1.subscribe(topic, async (msg, ack) => {
        if (msg.message.type === 'die-unacked' && !g1Grabbed) {
          g1Grabbed = true;
          await new Promise<void>((resolve) => {
            gateG1.release = resolve;
          });
          return;
        }
        seen.push(`g1:${msg.message.type}`);
        await ack.ack();
      });

      await g1.publish(topic, { id: 'g-1' as SagaMessageId, type: 'fast', payload: { x: 1 } });
      await g1.publishDelayed(topic, { id: 'g-2' as SagaMessageId, type: 'delayed', payload: { x: 2 } }, 140);
      await waitFor(() => Promise.resolve(seen.length >= 2 ? true : null));
      assertEquals(g1.fallbackUsed, false);

      const reclaimed: number[] = [];
      await g1.publish(topic, { id: 'g-3' as SagaMessageId, type: 'die-unacked', payload: { x: 3 } });
      await waitFor(() => Promise.resolve(g1Grabbed ? true : null));
      await g2.subscribe(topic, async (msg, ack) => {
        if (msg.message.type === 'die-unacked') {
          reclaimed.push(msg.deliveryAttempt ?? 1);
        }
        await ack.ack();
      });
      const attempt = await waitFor(() => Promise.resolve(reclaimed[0] ?? null), 4000);
      assertEquals(attempt >= 2, true);
      assertEquals(g2.reclaimedCount >= 1, true);
      assertEquals(g1.fallbackUsed, false);
      assertEquals(g2.fallbackUsed, false);
    } finally {
      gateG1.release();
      await g1.stop().catch(() => {});
      await g2.stop().catch(() => {});
    }
  },
});
