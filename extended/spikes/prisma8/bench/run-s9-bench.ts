import { join } from 'jsr:@std/path@1';
import { runCmd, waitForDb } from '../../../../harness/docker.ts';
import { percentile } from '../../../../harness/analyze.ts';
import { runS9, type S9OpResult } from '../../../subsystems/wave1/harness/s9-driver.ts';
import {
  cleanupSpikeResources,
  DIND_HOSTNAME,
  getImageMetrics,
  getPublishedPort,
  sampleContainers,
  type SpikeResourceStat,
  SPIKE_PREFIX,
  summarizeStats,
  waitForHttpStatus,
} from './common.ts';

const S9_IMAGE = 'spike-prisma8-s9:latest';
const PG_IMAGE = 'postgres:18';
const OUT_DIR = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/prisma8';

async function benchBulkOnly(
  baseUrl: string,
  concurrency = 4,
  durationMs = 5000,
): Promise<S9OpResult> {
  // Warm up 2 requests before timing
  for (let i = 0; i < 2; i++) {
    const r = await fetch(`${baseUrl}/orm/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 100 }),
    });
    const b = await r.json();
    if (r.status !== 201 || b.inserted !== 100) {
      throw new Error(`Bulk preflight failed: ${r.status} ${JSON.stringify(b)}`);
    }
  }
  const latencies: number[] = [];
  let requests = 0;
  let errors = 0;
  const tStart = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() - tStart < durationMs) {
        const t0 = performance.now();
        try {
          const r = await fetch(`${baseUrl}/orm/bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ count: 100 }),
          });
          await r.arrayBuffer();
          if (r.status === 201) {
            requests++;
            latencies.push(performance.now() - t0);
          } else {
            errors++;
          }
        } catch {
          errors++;
        }
      }
    }),
  );
  const elapsedSec = Math.max(0.001, (performance.now() - tStart) / 1000);
  const sorted = [...latencies].sort((a, b) => a - b);
  const rps = Number((requests / elapsedSec).toFixed(2));
  if (requests === 0 || errors > 0) {
    throw new Error(`Bulk bench failed: ok=${requests}, errors=${errors}`);
  }
  return {
    op: 'bulk',
    concurrency,
    requests,
    errors,
    rps,
    rowsPerSec: Number((rps * 100).toFixed(2)),
    p50Ms: Number((percentile(sorted, 50) ?? 0).toFixed(2)),
    p95Ms: Number((percentile(sorted, 95) ?? 0).toFixed(2)),
    p99Ms: Number((percentile(sorted, 99) ?? 0).toFixed(2)),
  };
}

async function main(): Promise<void> {
  await Deno.mkdir(OUT_DIR, { recursive: true });
  await cleanupSpikeResources();

  const suffix = Date.now().toString(36);
  const netName = `${SPIKE_PREFIX}-s9-net-${suffix}`;
  const dbCont = `${SPIKE_PREFIX}-s9-pg-${suffix}`;
  const appCont = `${SPIKE_PREFIX}-s9-app-${suffix}`;
  const dbUrl = 'postgresql://postgres:chirper@db:5432/chirper';

  const appImg = await getImageMetrics(S9_IMAGE);
  const pgImg = await getImageMetrics(PG_IMAGE);

  try {
    const netRes = await runCmd(['docker', 'network', 'create', netName]);
    if (netRes.code !== 0) throw new Error(netRes.stderr);

    const dbRun = await runCmd([
      'docker', 'run', '-d',
      '--name', dbCont,
      '--network', netName,
      '--network-alias', 'db',
      '--cpus=4.0',
      '--cpuset-cpus=4,5,12,13',
      '--memory=4g', '--memory-swap=4g',
      '--ulimit', 'nofile=65536:65536',
      '-e', 'POSTGRES_PASSWORD=chirper',
      '-e', 'POSTGRES_DB=chirper',
      PG_IMAGE,
    ]);
    if (dbRun.code !== 0) throw new Error(dbRun.stderr);
    await waitForDb(dbCont, 'postgres', 'chirper', 'chirper');

    const mig = await runCmd([
      'docker', 'run', '--rm',
      '--network', netName,
      '--name', `${SPIKE_PREFIX}-s9-mig-${suffix}`,
      '--cpus=1.0', '--cpuset-cpus=2',
      '--memory=4g', '--memory-swap=4g',
      '-e', `DATABASE_URL=${dbUrl}`,
      S9_IMAGE, 'migrate',
    ], { inherit: true });
    if (mig.code !== 0) throw new Error(`S9 migrate failed: ${mig.code}`);

    // Run full S9 suite with default ORM_BULK_MODE=createAndCount
    const appRun = await runCmd([
      'docker', 'run', '-d',
      '--name', appCont,
      '--network', netName,
      '--network-alias', 'app',
      '--cpus=1.0', '--cpuset-cpus=2',
      '--memory=4g', '--memory-swap=4g',
      '--ulimit', 'nofile=65536:65536',
      '-p', '0:8000',
      '-e', `DATABASE_URL=${dbUrl}`,
      '-e', 'ORM_BULK_MODE=createAndCount',
      '-e', 'DB_MAX_CONNECTIONS=20',
      S9_IMAGE,
    ]);
    if (appRun.code !== 0) throw new Error(appRun.stderr);
    const port = await getPublishedPort(appCont, 8000);
    const baseUrl = `http://${DIND_HOSTNAME}:${port}`;
    await waitForHttpStatus(`${baseUrl}/up`, 200);

    const idleStats = await sampleContainers([
      { name: appCont, role: 'app' },
      { name: dbCont, role: 'db' },
    ]);
    const idleAppMemMiB = idleStats.find((s) => s.role === 'app')?.memMiB ?? null;

    const stats: SpikeResourceStat[] = [];
    let stopStats = false;
    const sampler = (async () => {
      while (!stopStats) {
        stats.push(...await sampleContainers([
          { name: appCont, role: 'app' },
          { name: dbCont, role: 'db' },
        ]));
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();

    const s9Result = await runS9({
      baseUrl,
      concurrency: 16,
      bulkConcurrency: 4,
      durationMs: 5000,
    });

    stopStats = true;
    await sampler;

    // Remove app container, then benchmark W4 alternatives (createAll and sqlInsert) against clean seeded DB copy?
    // Or reset rows > 1000 first so table size matches identical starting state!
    await runCmd(['docker', 'rm', '-f', appCont]);

    const altBulkModes: Record<string, S9OpResult> = {};
    for (const mode of ['createAll', 'sqlInsert'] as const) {
      await runCmd([
        'docker', 'exec', dbCont, 'psql', '-U', 'postgres', '-d', 'chirper',
        '-c', 'DELETE FROM "chirps" WHERE "id" > 1000;',
      ]);
      const altCont = `${SPIKE_PREFIX}-s9-${mode}-${suffix}`;
      const altRun = await runCmd([
        'docker', 'run', '-d',
        '--name', altCont,
        '--network', netName,
        '--cpus=1.0', '--cpuset-cpus=2',
        '--memory=4g', '--memory-swap=4g',
        '--ulimit', 'nofile=65536:65536',
        '-p', '0:8000',
        '-e', `DATABASE_URL=${dbUrl}`,
        '-e', `ORM_BULK_MODE=${mode}`,
        '-e', 'DB_MAX_CONNECTIONS=20',
        S9_IMAGE,
      ]);
      if (altRun.code !== 0) throw new Error(altRun.stderr);
      const altPort = await getPublishedPort(altCont, 8000);
      const altUrl = `http://${DIND_HOSTNAME}:${altPort}`;
      await waitForHttpStatus(`${altUrl}/up`, 200);
      altBulkModes[mode] = await benchBulkOnly(altUrl, 4, 5000);
      await runCmd(['docker', 'rm', '-f', altCont]);
    }

    const appSummary = summarizeStats(stats, 'app');
    const dbSummary = summarizeStats(stats, 'db');
    const peakWholeRamMiB = Number(((appSummary.peakMemMiB ?? 0) + (dbSummary.peakMemMiB ?? 0)).toFixed(2));

    const out = {
      recordedAt: new Date().toISOString(),
      images: {
        app: { image: S9_IMAGE, ...appImg },
        pg: { image: PG_IMAGE, ...pgImg },
        wholeDeploymentMB: Number((appImg.mb + pgImg.mb).toFixed(2)),
      },
      pinning: {
        app: '--cpus=1.0 --cpuset-cpus=2 --memory=4g',
        db: '--cpus=4.0 --cpuset-cpus=4,5,12,13 --memory=4g',
      },
      idleAppMemMiB,
      s9: s9Result,
      bulkAlternatives: altBulkModes,
      resources: {
        app: appSummary,
        db: dbSummary,
        wholePeakMemMiB: peakWholeRamMiB,
      },
    };
    await Deno.writeTextFile(join(OUT_DIR, 's9.json'), JSON.stringify(out, null, 2) + '\n');
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await cleanupSpikeResources();
  }
}

await main();
