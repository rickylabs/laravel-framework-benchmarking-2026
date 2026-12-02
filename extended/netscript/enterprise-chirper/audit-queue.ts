/**
 * Durable async mention-extraction and audit worker for Enterprise Chirper v2.
 *
 * Uses `@netscript/queue` (`createTypedQueue` over `QueueProvider.DenoKv`) with
 * configurable retry attempts and a Deno KV-backed `DeadLetterStorePort`.
 *
 * @module
 */

import type { DenoKvAdapter } from '@netscript/kv';
import {
  createTypedQueue,
  type DeadLetterRecord,
  type DeadLetterStorePort,
  type MessageContext,
  QueueProvider,
} from '@netscript/queue';
import { z } from 'zod';
import type { MentionAuditRecord } from './contract.ts';

/** Queue job schema for durable async mention extraction and audit logging. */
export const MentionAuditJobSchema = z.object({
  jobId: z.string().min(1),
  chirpId: z.number().int().positive(),
  authorId: z.number().int().positive(),
  text: z.string().min(1),
  principal: z.string().min(1),
  traceparent: z.string().min(1),
  simulatePoison: z.boolean().optional(),
});

export type MentionAuditJob = z.infer<typeof MentionAuditJobSchema>;

/** Extract deduplicated `@handle` mentions from chirp text in appearance order. */
export function extractMentions(text: string): string[] {
  const seen = new Set<string>();
  const matches = text.matchAll(/@([A-Za-z0-9_]{1,32})/g);
  for (const match of matches) {
    const handle = match[1];
    if (handle) seen.add(handle);
  }
  return [...seen];
}

/** Deno KV-backed implementation of `@netscript/queue`'s `DeadLetterStorePort`. */
export class KvDeadLetterStore<T> implements DeadLetterStorePort<T> {
  constructor(
    private readonly kv: DenoKvAdapter,
    private readonly prefix: readonly string[] = ['chirper', 'dlq'],
  ) {}

  async append(record: DeadLetterRecord<T>): Promise<void> {
    await this.kv.set([...this.prefix, record.messageId], record);
  }

  async list(options?: { limit?: number }): Promise<DeadLetterRecord<T>[]> {
    const records: DeadLetterRecord<T>[] = [];
    for await (const entry of this.kv.list<DeadLetterRecord<T>>({
      prefix: [...this.prefix],
      limit: options?.limit,
    })) {
      records.push(entry.value);
    }
    return records;
  }

  async reprocess(
    reenqueue: (record: DeadLetterRecord<T>) => Promise<void>,
    options?: { limit?: number },
  ): Promise<number> {
    const entries: { key: readonly Deno.KvKeyPart[]; value: DeadLetterRecord<T> }[] = [];
    for await (const entry of this.kv.list<DeadLetterRecord<T>>({
      prefix: [...this.prefix],
      limit: options?.limit,
    })) {
      entries.push(entry);
    }
    let reprocessed = 0;
    for (const entry of entries) {
      await reenqueue(entry.value);
      await this.kv.delete(entry.key);
      reprocessed++;
    }
    return reprocessed;
  }

  async depth(): Promise<number> {
    let count = 0;
    for await (const _entry of this.kv.list<DeadLetterRecord<T>>({ prefix: [...this.prefix] })) {
      count++;
    }
    return count;
  }
}

/** Handle managing the Enterprise Chirper audit queue, DLQ, and processed index. */
export interface EnterpriseAuditWorker {
  readonly dlq: KvDeadLetterStore<MentionAuditJob>;
  enqueue(job: MentionAuditJob): Promise<void>;
  listRecords(limit?: number): readonly MentionAuditRecord[];
  stats(): Promise<{
    readonly processedTotal: number;
    readonly retriedTotal: number;
    readonly deadLetterDepth: number;
  }>;
  waitForProcessed(minTotal: number, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

/** Start the typed Deno KV audit worker with retry + dead-letter handling. */
export async function startEnterpriseAuditWorker(options: {
  readonly kv: DenoKvAdapter;
  readonly queueKvPath: string;
  readonly retryAttempts?: number;
  readonly retryDelayMs?: number;
}): Promise<EnterpriseAuditWorker> {
  const retryAttempts = options.retryAttempts ?? 2;
  const retryDelay = options.retryDelayMs ?? 15;
  const dlq = new KvDeadLetterStore<MentionAuditJob>(options.kv);

  const queue = createTypedQueue('chirper-enterprise-audit', MentionAuditJobSchema, {
    provider: QueueProvider.DenoKv,
    autoDiscover: false,
    disableAutoTracing: true,
    retryAttempts,
    retryDelay,
    deadLetterStore: dlq,
    connection: { denoKv: { path: options.queueKvPath } },
  });

  const records: MentionAuditRecord[] = [];
  let processedTotal = 0;
  let retriedTotal = 0;
  const waiters = new Set<{ target: number; resolve: () => void }>();
  const controller = new AbortController();

  const listenTask = queue.listen(
    async (job: MentionAuditJob, ctx: MessageContext) => {
      const attempt = Math.max(1, ctx.deliveryCount);
      if (attempt > 1) {
        retriedTotal++;
      }

      if (job.simulatePoison) {
        const message = `Forced poison audit failure for chirp ${job.chirpId}`;
        if (attempt >= retryAttempts + 1) {
          await ctx.nack({
            requeue: false,
            reason: 'max_attempts_exceeded',
            errorMessage: message,
          });
          return;
        }
        throw new Error(message);
      }

      const record: MentionAuditRecord = {
        chirpId: job.chirpId,
        authorId: job.authorId,
        mentions: extractMentions(job.text),
        principal: job.principal,
        traceparent: job.traceparent,
        attemptCount: attempt,
        processedAt: new Date().toISOString(),
      };

      await options.kv.set(['chirper', 'audit', String(job.chirpId), job.jobId], record);
      records.unshift(record);
      if (records.length > 500) {
        records.length = 500;
      }
      processedTotal++;
      for (const waiter of waiters) {
        if (processedTotal >= waiter.target) {
          waiter.resolve();
          waiters.delete(waiter);
        }
      }
    },
    { signal: controller.signal },
  );

  // Give Deno.Kv.listenQueue a micro-window to attach its listener cleanly.
  await new Promise((r) => setTimeout(r, 40));

  return {
    dlq,
    async enqueue(job: MentionAuditJob): Promise<void> {
      await queue.enqueue(job);
    },
    listRecords(limit = 50): readonly MentionAuditRecord[] {
      return records.slice(0, limit);
    },
    async stats(): Promise<{
      readonly processedTotal: number;
      readonly retriedTotal: number;
      readonly deadLetterDepth: number;
    }> {
      return {
        processedTotal,
        retriedTotal,
        deadLetterDepth: await dlq.depth(),
      };
    },
    async waitForProcessed(minTotal: number, timeoutMs = 3_000): Promise<void> {
      if (processedTotal >= minTotal) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(
              `Timed out waiting for processed=${minTotal} audit jobs (current=${processedTotal})`,
            ),
          );
        }, timeoutMs);
        const waiter = {
          target: minTotal,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        waiters.add(waiter);
      });
    },
    async stop(): Promise<void> {
      controller.abort();
      await queue.stop().catch(() => {});
      await listenTask.catch(() => {});
    },
  };
}
