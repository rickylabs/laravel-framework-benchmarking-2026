import { createWatcher, DebounceFilter, type WatchEvent } from '@netscript/watchers';

export interface WatcherStatsSnapshot {
  readonly watchDir: string;
  readonly mutationsIssued: number;
  readonly eventsSeen: number;
  readonly coalescedCount: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly settled: boolean;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export async function createS6WatcherSubsystem(watchDir: string) {
  await Deno.mkdir(watchDir, { recursive: true });
  const abortController = new AbortController();

  let mutationsIssued = 0;
  let eventsSeen = 0;
  let coalescedCount = 0;
  let settled = true;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let latenciesMs: number[] = [];
  const pendingWrites = new Map<string, number[]>();

  const markQuietReset = () => {
    if (quietTimer !== undefined) {
      clearTimeout(quietTimer);
    }
    quietTimer = setTimeout(() => {
      settled = true;
      quietTimer = undefined;
    }, 100);
  };

  let readyResolve: (() => void) | undefined;
  const readyPromise = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });

  // Pipe raw NativeStrategy events into @netscript/watchers DebounceFilter.
  let rawQueueResolve: (() => void) | undefined;
  const rawQueue: WatchEvent[] = [];

  async function* rawEventStream(): AsyncIterable<WatchEvent> {
    while (!abortController.signal.aborted) {
      if (rawQueue.length > 0) {
        const next = rawQueue.shift()!;
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        rawQueueResolve = resolve;
      });
    }
  }

  const watcher = createWatcher({
    paths: [watchDir],
    events: ['create', 'modify'],
    strategy: 'native',
    debounceMs: 0,
    contentHash: false,
    signal: abortController.signal,
    onReady: () => {
      readyResolve?.();
    },
  });

  const rawLoop = (async () => {
    try {
      for await (const item of watcher.watch()) {
        if ('type' in item) continue;
        const event = item;
        eventsSeen += 1;
        const times = pendingWrites.get(event.path);
        if (times && times.length > 0) {
          const startedAt = times.shift()!;
          latenciesMs.push(Math.max(0, performance.now() - startedAt));
        }
        settled = false;
        markQuietReset();
        rawQueue.push(event);
        const wakeup = rawQueueResolve;
        rawQueueResolve = undefined;
        wakeup?.();
      }
    } catch {
      // Closed on shutdown.
    }
  })();

  const debounceFilter = new DebounceFilter({ debounceMs: 35 }, abortController.signal);
  const debouncedLoop = (async () => {
    try {
      for await (const _coalesced of debounceFilter.apply(rawEventStream())) {
        coalescedCount += 1;
        markQuietReset();
      }
    } catch {
      // Closed on shutdown.
    }
  })();

  await readyPromise;

  return {
    async triggerBurst(files: number, mutations: number) {
      mutationsIssued = mutations;
      eventsSeen = 0;
      coalescedCount = 0;
      latenciesMs = [];
      pendingWrites.clear();
      settled = false;
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer);
        quietTimer = undefined;
      }

      const filePaths = Array.from(
        { length: files },
        (_, i) => `${watchDir.replace(/\/$/, '')}/watch-${i}.txt`,
      );

      // Run bounded concurrent writes so inotify captures rapid overlapping bursts cleanly.
      const batchSize = 25;
      for (let start = 0; start < mutations; start += batchSize) {
        const end = Math.min(mutations, start + batchSize);
        const batch: Promise<void>[] = [];
        for (let idx = start; idx < end; idx += 1) {
          const filePath = filePaths[idx % files];
          const issuedAt = performance.now();
          let list = pendingWrites.get(filePath);
          if (!list) {
            list = [];
            pendingWrites.set(filePath, list);
          }
          list.push(issuedAt);
          batch.push(Deno.writeTextFile(filePath, `m=${idx}\n`));
        }
        await Promise.all(batch);
      }

      markQuietReset();
      return { started: true, files, mutations };
    },
    stats(): WatcherStatsSnapshot {
      const sorted = [...latenciesMs].sort((a, b) => a - b);
      return {
        watchDir,
        mutationsIssued,
        eventsSeen,
        coalescedCount,
        p50Ms: percentile(sorted, 50),
        p99Ms: percentile(sorted, 99),
        settled,
      };
    },
    async close() {
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      abortController.abort();
      rawQueueResolve?.();
      await Promise.allSettled([rawLoop, debouncedLoop]);
    },
  };
}
