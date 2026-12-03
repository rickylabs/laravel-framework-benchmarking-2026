import { Client } from 'pg';
import { delay } from '@std/async';
import { configureLogging } from '@netscript/logger';
import { createService } from '@netscript/service';
import type { SagaMessage, SagaMessageId } from '@netscript/plugin-sagas-core';
import type { SagaTransportHandler, SagaTransportPort } from '@netscript/plugin-sagas-core/ports';
import { SingleCtePgSagaStore } from './single-cte-pg-store.ts';
import { PgListenNotifyTransport } from './transports/pg-listen-notify-transport.ts';
import { RedisStreamsTransport } from './transports/redis-streams-transport.ts';
import { GarnetLuaTransport } from './transports/garnet-lua-transport.ts';
import { RabbitMqSagaTransport } from './transports/rabbitmq-transport.ts';
import type {
  AppRole,
  ChirpWorkflowMessage,
  OutboxStatsSnapshot,
  SagaRecord,
  TransportBackendKind,
  WorkerStatsSnapshot,
} from './types.ts';

interface StepPayloadEnvelope {
  readonly sagaId: string;
  readonly chirpId: string;
  readonly failStep3: boolean;
  readonly delayMs: number;
  readonly outboxId?: string;
  readonly holdStep2Replica?: string;
  readonly holdMs?: number;
}

type DelayTransport = SagaTransportPort & {
  publishDelayed?(
    topic: string,
    message: SagaMessage,
    delayMs: number,
    headers?: Record<string, string>,
  ): Promise<void>;
  depths?(topic: string): Promise<{ ready: number; delayed: number; dlq: number }>;
};

const STEP_TOPIC = 'chirp.steps';

function resolveBackend(): TransportBackendKind {
  const raw = (Deno.env.get('TRANSPORT_BACKEND') ?? 'inproc').trim();
  switch (raw) {
    case 'inproc':
    case 'pg-listen-notify':
    case 'redis-streams':
    case 'garnet-lua':
    case 'rabbitmq-classic':
      return raw;
    default:
      throw new Error(`Unsupported TRANSPORT_BACKEND: ${raw}`);
  }
}

function resolveRole(): AppRole {
  return Deno.env.get('APP_ROLE') === 'worker' ? 'worker' : 'all';
}

function resolveLogLevel(): 'debug' | 'info' | 'warning' | 'error' {
  const raw = (Deno.env.get('LOG_LEVEL') ?? 'warning').toLowerCase();
  if (raw === 'warn') return 'warning';
  if (raw === 'debug' || raw === 'info' || raw === 'warning' || raw === 'error') {
    return raw;
  }
  return 'warning';
}

function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isTerminalStatus(status: SagaRecord['status']): boolean {
  return status === 'completed' || status === 'compensated' || status === 'failed';
}

class TerminalWaiterHub {
  readonly #waiters = new Map<string, Set<(record: SagaRecord) => void>>();

  wait(sagaId: string, timeoutMs = 30_000): Promise<SagaRecord | null> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let set = this.#waiters.get(sagaId);
      if (!set) {
        set = new Set();
        this.#waiters.set(sagaId, set);
      }
      const listener = (rec: SagaRecord) => {
        if (timer) clearTimeout(timer);
        set!.delete(listener);
        if (set!.size === 0) this.#waiters.delete(sagaId);
        resolve(rec);
      };
      set.add(listener);
      timer = setTimeout(() => {
        set!.delete(listener);
        if (set!.size === 0) this.#waiters.delete(sagaId);
        resolve(null);
      }, timeoutMs);
    });
  }

  notify(record: SagaRecord): void {
    const set = this.#waiters.get(record.sagaId);
    if (!set) return;
    for (const listener of [...set]) {
      listener(record);
    }
  }
}

class NativeS3Orchestrator {
  readonly backend: TransportBackendKind;
  readonly role: AppRole;
  readonly replicaId: string;
  readonly multiReplica: boolean;
  readonly store: SingleCtePgSagaStore;
  readonly transport: DelayTransport | null;

  readonly #databaseUrl: string;
  readonly #waiters = new TerminalWaiterHub();
  readonly #startedAt = new Date().toISOString();
  readonly #inflightSteps = new Map<string, { sagaId: string; step: string; startedAt: number }>();
  readonly #byStep: Record<string, number> = {
    step1_reserve_quota: 0,
    step2_persist_chirp: 0,
    step3_notify_audit: 0,
  };

  #duplicateSuppressedCount = 0;
  #ackedCountFallback = 0;
  #doneListener: Client | null = null;
  #outboxTimer: ReturnType<typeof setInterval> | null = null;
  #outboxRunning = false;
  #stopping = false;

  constructor(opts: {
    backend: TransportBackendKind;
    role: AppRole;
    replicaId: string;
    multiReplica: boolean;
    store: SingleCtePgSagaStore;
    transport: DelayTransport | null;
    databaseUrl: string;
  }) {
    this.backend = opts.backend;
    this.role = opts.role;
    this.replicaId = opts.replicaId;
    this.multiReplica = opts.multiReplica;
    this.store = opts.store;
    this.transport = opts.transport;
    this.#databaseUrl = opts.databaseUrl;
  }

  async start(): Promise<void> {
    await this.store.ensureSchema();

    if (this.role === 'all' && this.multiReplica) {
      await this.#connectDoneListener();
    }

    if (this.transport) {
      await this.transport.start();
      await this.transport.subscribe(STEP_TOPIC, this.#handleTransportMessage);
    }

    if (this.role === 'all') {
      if (this.backend === 'inproc') {
        await this.resumeIncompleteAndOutbox();
      }
      if (this.transport) {
        this.#outboxTimer = setInterval(() => {
          void this.#sweepOutbox().catch(() => {});
        }, 250);
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#outboxTimer) {
      clearInterval(this.#outboxTimer);
      this.#outboxTimer = null;
    }
    if (this.#doneListener) {
      const c = this.#doneListener;
      this.#doneListener = null;
      await c.end().catch(() => {});
    }
    if (this.transport) {
      await this.transport.stop('shutdown').catch(() => {});
    }
    await this.store.close().catch(() => {});
  }

  async #connectDoneListener(): Promise<void> {
    const client = new Client({ connectionString: this.#databaseUrl });
    client.on('error', () => {
      if (!this.#stopping && this.#doneListener === client) {
        this.#doneListener = null;
        setTimeout(() => {
          if (!this.#stopping) void this.#connectDoneListener().catch(() => {});
        }, 150);
      }
    });
    client.on('notification', (msg: { channel?: string; payload?: string }) => {
      if (msg.channel !== 's3_done' || !msg.payload) return;
      try {
        const rec = JSON.parse(msg.payload) as SagaRecord;
        if (rec?.sagaId && isTerminalStatus(rec.status)) {
          this.#waiters.notify(rec);
          return;
        }
      } catch {
        // Fallback lookup below if payload is plain sagaId
      }
      const sagaId = msg.payload;
      void this.store.getSaga(sagaId).then((rec) => {
        if (rec && isTerminalStatus(rec.status)) {
          this.#waiters.notify(rec);
        }
      }).catch(() => {});
    });
    await client.connect();
    await client.query('LISTEN s3_done');
    this.#doneListener = client;
  }

  async #publishStep(
    payload: StepPayloadEnvelope,
    step: ChirpWorkflowMessage['step'],
    delayMs = 0,
  ): Promise<void> {
    if (!this.transport) return;
    const msg: SagaMessage = {
      id: (payload.outboxId ?? `${payload.sagaId}:${step}`) as SagaMessageId,
      type: step,
      payload,
      occurredAt: new Date(),
    };
    if (delayMs > 0 && this.transport.publishDelayed) {
      await this.transport.publishDelayed(STEP_TOPIC, msg, delayMs, {
        'x-saga-id': payload.sagaId,
      });
      return;
    }
    await this.transport.publish(STEP_TOPIC, msg);
  }

  #handleTransportMessage: SagaTransportHandler = async (transportMsg, ack) => {
    const raw = transportMsg.message.payload as StepPayloadEnvelope;
    const step = transportMsg.message.type as ChirpWorkflowMessage['step'];
    const inflightKey = `${raw.sagaId}:${step}:${transportMsg.deliveryAttempt}:${crypto.randomUUID().slice(0, 6)}`;
    this.#inflightSteps.set(inflightKey, {
      sagaId: raw.sagaId,
      step,
      startedAt: Date.now(),
    });

    try {
      if (step === 'step1_reserve_quota') {
        const nextOutboxId = `${raw.sagaId}:step2`;
        const res = await this.store.step1ReserveQuotaCte({
          sagaId: raw.sagaId,
          chirpId: raw.chirpId,
          prevOutboxId: raw.outboxId,
          nextOutboxId,
          nextTopic: STEP_TOPIC,
          nextPayload: {
            ...raw,
            outboxId: nextOutboxId,
          },
          replicaId: this.replicaId,
        });
        if (!res.applied) {
          this.#duplicateSuppressedCount++;
          if (res.record && isTerminalStatus(res.record.status)) {
            this.#waiters.notify(res.record);
            await ack.ack();
            return;
          }
          if (
            res.record &&
            (transportMsg.deliveryAttempt ?? 1) > 1 &&
            !res.record.stepsCompleted.includes('persist_chirp')
          ) {
            await this.#publishStep({ ...raw, outboxId: nextOutboxId }, 'step2_persist_chirp');
          }
          await ack.ack();
          return;
        }
        this.#byStep.step1_reserve_quota++;
        await this.#publishStep({ ...raw, outboxId: nextOutboxId }, 'step2_persist_chirp');
        await ack.ack();
        return;
      }

      if (step === 'step2_persist_chirp') {
        if (raw.holdStep2Replica && raw.holdStep2Replica === this.replicaId) {
          const holdDuration = Math.max(100, raw.holdMs ?? 15_000);
          await delay(holdDuration);
          if (this.#stopping) return;
        }

        const nextOutboxId = `${raw.sagaId}:step3`;
        const res = await this.store.step2PersistChirpCte({
          sagaId: raw.sagaId,
          chirpId: raw.chirpId,
          delayMs: raw.delayMs,
          prevOutboxId: raw.outboxId,
          nextOutboxId,
          nextTopic: STEP_TOPIC,
          nextPayload: {
            ...raw,
            outboxId: nextOutboxId,
          },
          replicaId: this.replicaId,
        });
        if (!res.applied) {
          this.#duplicateSuppressedCount++;
          if (res.record && isTerminalStatus(res.record.status)) {
            this.#waiters.notify(res.record);
            await ack.ack();
            return;
          }
          if (
            res.record &&
            (transportMsg.deliveryAttempt ?? 1) > 1 &&
            !res.record.stepsCompleted.includes('notify_audit') &&
            raw.delayMs === 0
          ) {
            await this.#publishStep({ ...raw, outboxId: nextOutboxId }, 'step3_notify_audit');
          }
          await ack.ack();
          return;
        }
        this.#byStep.step2_persist_chirp++;
        await this.#publishStep(
          { ...raw, outboxId: nextOutboxId },
          'step3_notify_audit',
          raw.delayMs,
        );
        await ack.ack();
        return;
      }

      if (step === 'step3_notify_audit') {
        const res = await this.store.step3CompleteOrCompensateCte({
          sagaId: raw.sagaId,
          chirpId: raw.chirpId,
          failStep3: raw.failStep3,
          prevOutboxId: raw.outboxId,
          replicaId: this.replicaId,
          notifyDone: this.multiReplica,
        });
        if (!res.applied) {
          this.#duplicateSuppressedCount++;
        } else {
          this.#byStep.step3_notify_audit++;
        }
        await ack.ack();
        if (res.record && isTerminalStatus(res.record.status)) {
          this.#waiters.notify(res.record);
        }
        return;
      }

      await ack.nack(`dead_letter:Unknown step: ${step}`);
    } finally {
      this.#inflightSteps.delete(inflightKey);
    }
  };

  async #runInprocRemainder(
    record: SagaRecord,
    opts?: { initialCreated?: boolean },
  ): Promise<SagaRecord> {
    let cur = record;
    const basePayload: StepPayloadEnvelope = {
      sagaId: cur.sagaId,
      chirpId: cur.chirpId,
      failStep3: cur.failStep3,
      delayMs: cur.delayMs,
    };

    if (!cur.stepsCompleted.includes('reserve_quota')) {
      const s1 = await this.store.step1ReserveQuotaCte({
        sagaId: cur.sagaId,
        chirpId: cur.chirpId,
        prevOutboxId: `${cur.sagaId}:step1`,
        nextOutboxId: `${cur.sagaId}:step2`,
        nextTopic: 'inproc',
        nextPayload: basePayload as unknown as Record<string, unknown>,
        replicaId: this.replicaId,
      });
      if (s1.applied) {
        this.#byStep.step1_reserve_quota++;
        this.#ackedCountFallback++;
      } else {
        this.#duplicateSuppressedCount++;
      }
      if (s1.record) cur = s1.record;
    }

    if (!cur.stepsCompleted.includes('persist_chirp') && cur.status === 'running') {
      const s2 = await this.store.step2PersistChirpCte({
        sagaId: cur.sagaId,
        chirpId: cur.chirpId,
        delayMs: cur.delayMs,
        prevOutboxId: `${cur.sagaId}:step2`,
        nextOutboxId: `${cur.sagaId}:step3`,
        nextTopic: 'inproc',
        nextPayload: basePayload as unknown as Record<string, unknown>,
        replicaId: this.replicaId,
      });
      if (s2.applied) {
        this.#byStep.step2_persist_chirp++;
        this.#ackedCountFallback++;
      } else {
        this.#duplicateSuppressedCount++;
      }
      if (s2.record) cur = s2.record;
    }

    if (cur.status === 'running') {
      if (cur.delayMs > 0 && opts?.initialCreated) {
        await delay(cur.delayMs);
        if (this.#stopping) return cur;
      }
      const s3 = await this.store.step3CompleteOrCompensateCte({
        sagaId: cur.sagaId,
        chirpId: cur.chirpId,
        failStep3: cur.failStep3,
        prevOutboxId: `${cur.sagaId}:step3`,
        replicaId: this.replicaId,
        notifyDone: false,
      });
      if (s3.applied) {
        this.#byStep.step3_notify_audit++;
        this.#ackedCountFallback++;
      } else {
        this.#duplicateSuppressedCount++;
      }
      if (s3.record) cur = s3.record;
    }

    return cur;
  }

  async #sweepOutbox(): Promise<void> {
    if (this.#stopping || this.#outboxRunning || !this.transport) return;
    this.#outboxRunning = true;
    try {
      const rows = await this.store.claimDueOutboxRows(32);
      for (const row of rows) {
        const saga = await this.store.getSaga(row.instanceId);
        if (!saga || isTerminalStatus(saga.status)) {
          await this.store.markOutboxDispatched(row.outboxId);
          continue;
        }
        const payload = row.payload as unknown as StepPayloadEnvelope;
        let step: ChirpWorkflowMessage['step'] = 'step1_reserve_quota';
        if (row.outboxId.endsWith(':step2')) step = 'step2_persist_chirp';
        else if (row.outboxId.endsWith(':step3')) step = 'step3_notify_audit';

        await this.#publishStep(
          {
            ...payload,
            sagaId: saga.sagaId,
            chirpId: saga.chirpId,
            outboxId: row.outboxId,
          },
          step,
          0,
        );
      }
    } finally {
      this.#outboxRunning = false;
    }
  }

  async resumeIncompleteAndOutbox(): Promise<void> {
    const incomplete = await this.store.listIncomplete();
    for (const rec of incomplete) {
      await this.store.incrementAttempt(rec.sagaId);
      if (this.backend === 'inproc') {
        void this.#runInprocRemainder(rec, { initialCreated: false }).catch(() => {});
      } else {
        const nextStep: ChirpWorkflowMessage['step'] = !rec.stepsCompleted.includes('reserve_quota')
          ? 'step1_reserve_quota'
          : !rec.stepsCompleted.includes('persist_chirp')
          ? 'step2_persist_chirp'
          : 'step3_notify_audit';
        const suffix = nextStep === 'step1_reserve_quota'
          ? 'step1'
          : nextStep === 'step2_persist_chirp'
          ? 'step2'
          : 'step3';
        await this.#publishStep(
          {
            sagaId: rec.sagaId,
            chirpId: rec.chirpId,
            failStep3: rec.failStep3,
            delayMs: 0,
            outboxId: `${rec.sagaId}:${suffix}`,
          },
          nextStep,
          0,
        );
      }
    }
  }

  async publish(input: {
    chirpId: string;
    failStep3: boolean;
    delayMs: number;
    asyncMode: boolean;
    holdStep2Replica?: string;
    holdMs?: number;
  }): Promise<{ readonly record: SagaRecord; readonly statusCode: 200 | 202 }> {
    const sagaId = `saga-${input.chirpId}`;
    const step1OutboxId = `${sagaId}:step1`;
    const step1Payload: StepPayloadEnvelope = {
      sagaId,
      chirpId: input.chirpId,
      failStep3: input.failStep3,
      delayMs: input.delayMs,
      outboxId: step1OutboxId,
      ...(input.holdStep2Replica ? { holdStep2Replica: input.holdStep2Replica } : {}),
      ...(input.holdMs ? { holdMs: input.holdMs } : {}),
    };

    const { created, record } = await this.store.initChirpSagaCte({
      chirpId: input.chirpId,
      failStep3: input.failStep3,
      delayMs: input.delayMs,
      step1OutboxId,
      step1Topic: this.backend === 'inproc' ? 'inproc' : STEP_TOPIC,
      step1Payload: step1Payload as unknown as Record<string, unknown>,
      originReplica: this.replicaId,
    });

    if (!created) {
      return {
        record,
        statusCode: isTerminalStatus(record.status) ? 200 : 202,
      };
    }

    if (this.backend === 'inproc') {
      if (input.delayMs > 0 || input.asyncMode) {
        void this.#runInprocRemainder(record, { initialCreated: true }).catch(() => {});
        return { record, statusCode: 202 };
      }
      const done = await this.#runInprocRemainder(record, { initialCreated: true });
      return { record: done, statusCode: isTerminalStatus(done.status) ? 200 : 202 };
    }

    if (input.delayMs > 0 || input.asyncMode) {
      await this.#publishStep(step1Payload, 'step1_reserve_quota', 0);
      return { record, statusCode: 202 };
    }

    const waitPromise = this.#waiters.wait(sagaId, 30_000);
    await this.#publishStep(step1Payload, 'step1_reserve_quota', 0);

    // Check right away in case Step 3 completed before waiter or multi-replica notify raced
    const immediate = await this.store.getSaga(sagaId);
    if (immediate && isTerminalStatus(immediate.status)) {
      this.#waiters.notify(immediate);
      return { record: immediate, statusCode: 200 };
    }

    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    const pollRace = this.multiReplica
      ? new Promise<SagaRecord | null>((resolve) => {
        fallbackTimer = setInterval(async () => {
          const cur = await this.store.getSaga(sagaId).catch(() => null);
          if (cur && isTerminalStatus(cur.status)) {
            resolve(cur);
          }
        }, 50);
      })
      : null;

    const done = await (pollRace ? Promise.race([waitPromise, pollRace]) : waitPromise);
    if (fallbackTimer) clearInterval(fallbackTimer);

    if (done && isTerminalStatus(done.status)) {
      return { record: done, statusCode: 200 };
    }
    const latest = await this.store.getSaga(sagaId);
    return {
      record: latest ?? record,
      statusCode: latest && isTerminalStatus(latest.status) ? 200 : 202,
    };
  }

  async outboxStats(): Promise<OutboxStatsSnapshot> {
    return await this.store.outboxStats();
  }

  async workerStats(): Promise<WorkerStatsSnapshot> {
    let ackedCount = this.#ackedCountFallback;
    let reclaimedCount = 0;
    let redeliveredCount = 0;
    let deadLetteredCount = 0;
    let queueDepth: number | undefined;
    let delayedDepth: number | undefined;
    let dlqDepth: number | undefined;
    let fallbackUsed: boolean | undefined;
    let fallbackReason: string | undefined;

    if (this.transport instanceof PgListenNotifyTransport) {
      ackedCount = this.transport.ackedCount;
      reclaimedCount = this.transport.reclaimedCount;
      redeliveredCount = this.transport.redeliveredCount;
      deadLetteredCount = this.transport.deadLetteredCount;
      const d = await this.transport.depths(STEP_TOPIC);
      queueDepth = d.ready;
      delayedDepth = d.delayed;
      dlqDepth = d.dlq;
    } else if (this.transport instanceof RedisStreamsTransport) {
      ackedCount = this.transport.ackedCount;
      reclaimedCount = this.transport.reclaimedCount;
      redeliveredCount = this.transport.redeliveredCount;
      deadLetteredCount = this.transport.deadLetteredCount;
      const d = await this.transport.depths(STEP_TOPIC);
      queueDepth = d.ready;
      delayedDepth = d.delayed;
      dlqDepth = d.dlq;
    } else if (this.transport instanceof GarnetLuaTransport) {
      ackedCount = this.transport.ackedCount;
      reclaimedCount = this.transport.reclaimedCount;
      redeliveredCount = this.transport.redeliveredCount;
      deadLetteredCount = this.transport.deadLetteredCount;
      fallbackUsed = this.transport.fallbackUsed;
      fallbackReason = this.transport.fallbackReason;
      const d = await this.transport.depths(STEP_TOPIC);
      queueDepth = d.ready;
      delayedDepth = d.delayed;
      dlqDepth = d.dlq;
    } else if (this.transport instanceof RabbitMqSagaTransport) {
      ackedCount = this.transport.ackedCount;
      redeliveredCount = this.transport.redeliveredCount;
      deadLetteredCount = this.transport.deadLetteredCount;
    }

    return {
      replicaId: this.replicaId,
      role: this.role,
      backend: this.backend,
      pid: Deno.pid,
      startedAt: this.#startedAt,
      ackedCount,
      reclaimedCount,
      redeliveredCount,
      deadLetteredCount,
      duplicateSuppressedCount: this.#duplicateSuppressedCount,
      inflightCount: this.#inflightSteps.size,
      inflightSagas: [...new Set([...this.#inflightSteps.values()].map((s) => s.sagaId))],
      inflightStep2Sagas: [
        ...new Set(
          [...this.#inflightSteps.values()]
            .filter((s) => s.step === 'step2_persist_chirp')
            .map((s) => s.sagaId),
        ),
      ],
      byStep: { ...this.#byStep },
      ...(queueDepth !== undefined ? { queueDepth } : {}),
      ...(delayedDepth !== undefined ? { delayedDepth } : {}),
      ...(dlqDepth !== undefined ? { dlqDepth } : {}),
      ...(fallbackUsed !== undefined ? { fallbackUsed } : {}),
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    };
  }
}

function createTransport(
  backend: TransportBackendKind,
  opts: {
    store: SingleCtePgSagaStore;
    databaseUrl: string;
    replicaId: string;
  },
): DelayTransport | null {
  const concurrency = envInt('WORKER_CONCURRENCY', 16);
  const prefetch = envInt('WORKER_PREFETCH', 4);
  const leaseMs = envInt('LEASE_MS', 500);

  switch (backend) {
    case 'inproc':
      return null;
    case 'pg-listen-notify':
      return new PgListenNotifyTransport({
        pool: opts.store.pool,
        databaseUrl: opts.databaseUrl,
        consumerId: opts.replicaId,
        concurrency,
        claimBatchSize: 2,
        leaseMs: envInt('LEASE_MS', 600),
        sweepIntervalMs: 120,
      });
    case 'redis-streams': {
      const redisUrl = Deno.env.get('REDIS_URL');
      if (!redisUrl) throw new Error('REDIS_URL is required for TRANSPORT_BACKEND=redis-streams');
      return new RedisStreamsTransport({
        redisUrl,
        consumerName: opts.replicaId,
        concurrency,
        readCount: 2,
        minIdleTimeMs: leaseMs,
        reclaimIntervalMs: 150,
        delayedPollMs: 25,
      });
    }
    case 'garnet-lua': {
      const garnetUrl = Deno.env.get('GARNET_URL') ?? Deno.env.get('REDIS_URL');
      if (!garnetUrl) throw new Error('GARNET_URL is required for TRANSPORT_BACKEND=garnet-lua');
      return new GarnetLuaTransport({
        garnetUrl,
        consumerId: opts.replicaId,
        concurrency,
        claimBatchSize: 2,
        leaseMs,
        reclaimIntervalMs: 150,
        delayedPollMs: 25,
      });
    }
    case 'rabbitmq-classic': {
      const amqpUrl = Deno.env.get('AMQP_URL');
      if (!amqpUrl) throw new Error('AMQP_URL is required for TRANSPORT_BACKEND=rabbitmq-classic');
      return new RabbitMqSagaTransport({
        url: amqpUrl,
        queueType: 'classic',
        delayQueueType: 'classic',
        confirmMode: 'per-message',
        prefetch,
        maxDeliveries: 5,
      });
    }
  }
}

if (import.meta.main) {
  await configureLogging({ level: resolveLogLevel(), format: 'text' });

  const databaseUrl = Deno.env.get('DATABASE_URL');
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }
  const backend = resolveBackend();
  const role = resolveRole();
  const replicaId = Deno.env.get('REPLICA_ID') ?? (role === 'worker' ? 'worker-2' : 'app-1');
  const multiReplica = Deno.env.get('MULTI_REPLICA') === '1';

  const poolMax = envInt('PG_POOL_MAX', 24);
  const store = SingleCtePgSagaStore.fromUrl(databaseUrl, poolMax);

  const command = Deno.env.get('S3_COMMAND') ?? Deno.env.get('WAVE3_COMMAND') ?? Deno.args[0] ?? '';
  if (command === 'migrate') {
    await store.ensureSchema();
    if (backend === 'pg-listen-notify') {
      const pgT = new PgListenNotifyTransport({ pool: store.pool, databaseUrl });
      await pgT.ensureSchema();
    }
    await store.close();
    Deno.exit(0);
  }

  const transport = createTransport(backend, { store, databaseUrl, replicaId });
  const orchestrator = new NativeS3Orchestrator({
    backend,
    role,
    replicaId,
    multiReplica,
    store,
    transport,
    databaseUrl,
  });

  await orchestrator.start();

  const port = envInt('PORT', 8000);
  const app = createService(
    {},
    { name: 'sagas-core-native-s3', version: '0.2.0' },
  )
    .withHealth()
    .route('get', '/up', (c) =>
      c.json({
        ok: true,
        backend: orchestrator.backend,
        role: orchestrator.role,
        replicaId: orchestrator.replicaId,
      }, 200))
    .route('post', '/sagas/publish', async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON body' }, 400);
      }
      const raw = (body ?? {}) as Record<string, unknown>;
      const chirpId = typeof raw.chirpId === 'string' ? raw.chirpId : '';
      if (!chirpId) {
        return c.json({ code: 'VALIDATION_ERROR', message: 'chirpId is required' }, 400);
      }
      const failStep3 = raw.failStep3 === true;
      const delayMs =
        typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs) && raw.delayMs >= 0
          ? Math.floor(raw.delayMs)
          : 0;
      const asyncMode = raw.async === true;
      const holdStep2Replica = typeof raw.holdStep2Replica === 'string'
        ? raw.holdStep2Replica
        : undefined;
      const holdMs = typeof raw.holdMs === 'number' && Number.isFinite(raw.holdMs)
        ? Math.floor(raw.holdMs)
        : undefined;

      const { record, statusCode } = await orchestrator.publish({
        chirpId,
        failStep3,
        delayMs,
        asyncMode,
        holdStep2Replica,
        holdMs,
      });

      return c.json(
        {
          sagaId: record.sagaId,
          chirpId: record.chirpId,
          status: record.status,
          stepsCompleted: record.stepsCompleted,
          compensatedSteps: record.compensatedSteps,
        },
        statusCode,
      );
    })
    .route('get', '/sagas/:id', async (c) => {
      const id = c.req.param('id') ?? '';
      const record = await orchestrator.store.getSaga(id);
      if (!record) {
        return c.json({ code: 'NOT_FOUND', message: `Saga ${id} not found` }, 404);
      }
      return c.json(record, 200);
    })
    .route('get', '/stats', async (c) => {
      const stats = await orchestrator.store.stats();
      return c.json(stats, 200);
    })
    .route('get', '/outbox/stats', async (c) => {
      const outbox = await orchestrator.outboxStats();
      return c.json(outbox, 200);
    })
    .route('get', '/worker/stats', async (c) => {
      const wstats = await orchestrator.workerStats();
      return c.json(wstats, 200);
    })
    .build();

  const server = Deno.serve({ port, hostname: '0.0.0.0' }, (req) => app.fetch(req));

  const shutdown = async () => {
    await server.shutdown().catch(() => {});
    await orchestrator.stop();
    Deno.exit(0);
  };
  Deno.addSignalListener('SIGTERM', () => void shutdown());
  Deno.addSignalListener('SIGINT', () => void shutdown());
}
