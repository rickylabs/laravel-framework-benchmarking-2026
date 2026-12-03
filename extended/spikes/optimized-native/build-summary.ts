const BASE_RES = '/home/agent/projects/laravel-framework-benchmarking-2026/results';
const OUT_DIR = `${BASE_RES}/spikes/optimized-native`;

async function readJson<T = unknown>(path: string): Promise<T> {
  return JSON.parse(await Deno.readTextFile(path)) as T;
}

const profiles = await readJson<Record<string, {
  name: string;
  burst: { rps: number; requests: number; errors: number; latencyMs: Record<string, number> };
  summary: {
    totalSamples: number;
    activeHits: number;
    usPerReqBudget: number;
    categoryBreakdown: unknown[];
    topSelf: unknown[];
  };
}>>(`${OUT_DIR}/profiles/all-profiles-summary.json`);

const depRouterOrpcVal = await readJson<Record<string, unknown>>(`${OUT_DIR}/dep-bench-router-orpc-val.json`);
const depRedisPg = await readJson<Record<string, unknown>>(`${OUT_DIR}/dep-bench-redis-pg.json`);
const matrix = await readJson<Record<string, unknown>>(`${OUT_DIR}/matrix-results.json`);
const stage3 = await readJson<Record<string, unknown>>(`${OUT_DIR}/stage3-enterprise.json`);

const w1 = await readJson<{ targets: Record<string, { footprint: unknown; result: unknown }> }>(
  `${BASE_RES}/subsystems/wave1/summary.json`,
);
const w2 = await readJson<{ targets: Record<string, { footprint: unknown; result: unknown }> }>(
  `${BASE_RES}/subsystems/wave2/summary.json`,
);
const w3 = await readJson<{ targets: Record<string, { footprint: unknown; result: unknown }> }>(
  `${BASE_RES}/subsystems/wave3/summary.json`,
);
const slo = await readJson<{
  footprint: Record<string, unknown>;
  maxSloRps: Record<string, unknown>;
}>(`${BASE_RES}/enterprise/slo-discovery/summary.json`);

const compactProfile = (p: typeof profiles[string]) => ({
  name: p.name,
  rps: p.burst.rps,
  requests: p.burst.requests,
  latencyMs: p.burst.latencyMs,
  usPerReqBudget: p.summary.usPerReqBudget,
  activeHits: p.summary.activeHits,
  totalSamples: p.summary.totalSamples,
  categoryBreakdown: p.summary.categoryBreakdown,
  topSelf: p.summary.topSelf.slice(0, 8),
});

const summary = {
  lane: 'spike-lane-6-optimized-native',
  generatedAt: new Date().toISOString(),
  stage1V8Profiles: Object.fromEntries(
    Object.entries(profiles).map(([k, v]) => [k, compactProfile(v)]),
  ),
  stage1Dependencies: {
    routerOrpcValidators: depRouterOrpcVal,
    redisAndPostgres: depRedisPg,
  },
  stage2Matrix: {
    crossingTaxDinD: matrix.crossingTaxDinD ?? null,
    subsystems: {
      s5: {
        baselines: {
          netscriptInProcess: w1.targets['netscript-s5-in-process'].result,
          netscriptWorkerPool: w1.targets['netscript-s5-worker-pool'].result,
          laravelRust: w1.targets['laravel-rust-s5'].result,
        },
        experiments: matrix.s5,
      },
      s6: {
        baselines: {
          netscript: w3.targets['netscript-s6'].result,
          laravelRust: w3.targets['laravel-rust-s6'].result,
        },
        experiments: matrix.s6,
      },
      s7: {
        baselines: {
          netscript: w1.targets['netscript-s7'].result,
          laravelRust: w1.targets['laravel-rust-s7'].result,
        },
        experiments: matrix.s7,
      },
      s8: {
        baselines: {
          netscript: w2.targets['netscript-s8'].result,
          encore: w2.targets['encore-s8'].result,
          laravelRust: w2.targets['laravel-rust-s8'].result,
        },
        experiments: matrix.s8,
      },
      s9: {
        baselines: {
          netscriptPrismaPg: w1.targets['netscript-s9-prisma-pg'].result,
          netscriptRawPg: w1.targets['netscript-s9-raw-pg'].result,
          laravelRustSqlxPg: w1.targets['laravel-rust-s9-sqlx-pg'].result,
        },
        experiments: matrix.s9 ?? (depRedisPg.postgres as Record<string, unknown>),
        depBenchPgDrivers: depRedisPg.postgres,
      },
      s10: {
        baselines: {
          netscript: w3.targets['netscript-s10'].result,
          laravelRust: w3.targets['laravel-rust-s10'].result,
        },
        experiments: matrix.s10,
        depBenchValidators: depRouterOrpcVal.validators,
      },
    },
  },
  stage3Enterprise: {
    baselines: {
      footprint: slo.footprint,
      maxSloRps: slo.maxSloRps,
    },
    prototype: stage3,
  },
};

const outPath = `${OUT_DIR}/summary.json`;
await Deno.writeTextFile(outPath, JSON.stringify(summary, null, 2) + '\n');
console.log(`Wrote consolidated summary: ${outPath}`);
