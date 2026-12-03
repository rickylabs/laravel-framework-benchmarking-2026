import { join } from 'jsr:@std/path@1';

const SPIKE_RESULTS_DIR = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/prisma8';
const WAVE1_SUMMARY = '/home/agent/projects/laravel-framework-benchmarking-2026/results/subsystems/wave1/summary.json';
const PHASEC_SUMMARY = '/home/agent/projects/laravel-framework-benchmarking-2026/results/summary.json';
const BUILDS_SUMMARY = '/home/agent/projects/laravel-framework-benchmarking-2026/results/builds/summary.json';
const CS_SRC_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/coldstart/netscript-deno-pg.json';
const CS_CMP_FILE = '/home/agent/projects/laravel-framework-benchmarking-2026/results/coldstart/netscript-deno-compiled-pg.json';

function readJson(path: string) {
  return JSON.parse(Deno.readTextFileSync(path));
}

const s9 = readJson(join(SPIKE_RESULTS_DIR, 's9.json'));
const coldstart = readJson(join(SPIKE_RESULTS_DIR, 'coldstart.json'));
const ceiling = readJson(join(SPIKE_RESULTS_DIR, 'phasec-ceiling.json'));
const steady = readJson(join(SPIKE_RESULTS_DIR, 'phasec-steady.json'));

const wave1 = readJson(WAVE1_SUMMARY);
const phasec = readJson(PHASEC_SUMMARY);
const builds = readJson(BUILDS_SUMMARY);
const baseCsSrc = readJson(CS_SRC_FILE);
const baseCsCmp = readJson(CS_CMP_FILE);

function extractS9Target(id: string) {
  const t = wave1.targets[id];
  return {
    target: id,
    footprint: t.footprint,
    correctness: t.result.correctness,
    ops: Object.fromEntries(t.result.ops.map((o: Record<string, unknown>) => [o.op, o])),
  };
}

function findAgg(profile: string, app: string) {
  return phasec.aggregations.find((a: Record<string, unknown>) => a.profile === profile && a.app === app);
}

const spikeS9Ops = Object.fromEntries(
  s9.s9.ops.map((o: Record<string, unknown>) => [o.op, o]),
);

const summary = {
  spike: 'prisma8',
  generatedAt: new Date().toISOString(),
  verdict: {
    recommendation: 'WAIT',
    action: 'Hold #313 Prisma 8 cutover until GA + ORM runtime row-decode performance parity; prioritize #2736 (PostgresAdapter + MySQL adapter fixes + raw/SQL escape hatch) for NetScript 0.0.11.',
    reasons: [
      '1-vCPU HTTP+PG ceiling collapsed 2.84x vs Prisma 7 (323.8 vs 919.9 clean winning-window RPS source; 363.0 compiled; ~500 RPS saturated plateau; 787.2 MiB peak RAM vs 656.4 MiB).',
      'Wave F1 S9 ORM reads regressed 2.35x-3.32x (PK 2,225.76 vs 7,397.57 RPS; Page 747.19 vs 1,755.14; JSONB 727.01 vs 1,931.06) and app peak RAM jumped 2.74x (485.3 vs 177.0 MiB).',
      'W4 bulk insert bottleneck IS fixed: createAndCount hit 388.05 RPS (38,805 rows/s, 3.99x faster than Prisma 7 createMany 97.35 RPS), and sql.insert hit 407.87 RPS, though still 2.67x-2.81x slower than Raw PG (1,090.83 RPS).',
      'Cold start regressed 2.12x source (1,724 vs 813 ms p50) and 2.99x compiled (978 vs 327 ms p50).',
      'Incremental deno check on Chirper NetScript service slowed 2.38x (2,213.3 vs 930.3 ms p50); TS-builder no-emit contract.ts fails --isolatedDeclarations (TS9010/TS2883).',
      'Extreme RC churn: 526 documented breaking/upgrade changes across 26 transitions (rc.1 -> rc.27), while @prisma/orm-mysql has now landed at rc.27/rc.28 upstream.',
    ],
  },
  packages: {
    prismaCli: '8.0.0-rc.38',
    ormPostgres: '8.0.0-rc.27',
    ormToolchain: '8.0.0-rc.27',
    ormFamilySql: '8.0.0-rc.27',
    ormFramework: '8.0.0-rc.27',
    ormTargetPostgres: '8.0.0-rc.27',
    ormMysqlLatestObservedOnNpm: {
      versionChecked: '8.0.0-rc.27',
      distTags: { latest: '8.0.0-rc.25', next: '8.0.0-rc.28', dev: '8.0.1-dev.45' },
    },
    peersInstalled: {
      pg: '^8.22.0 (8.23.1 resolved in Deno)',
      '@types/pg': '^8.20.0',
      'temporal-polyfill': '^1.0.8 (1.0.9 resolved in Deno)',
      arktype: '^2.2.9',
    },
    environment: {
      deno: '2.9.8 (v8 15.0.245.2-rusty, typescript 6.0.3)',
      node: 'v24.20.0',
      postgres: 'postgres:18',
    },
  },
  denoToolchainProbes: {
    nativeDenoExecutionWithoutPatchingOrVendoring: true,
    denoHostedContractEmit: true,
    deterministicContractEmitSha256Verified: true,
    deterministicEmitHashes: {
      pslContractJsonSha256: '8476ab5a3e1397102342ee44ca7083d6e9c7a08e53875fb51a453a2ffef66dd8',
      pslContractDtsSha256: '1ce8a4b67bae5ff4a1c7df6fe75e945be6b4df9bc7a86b909594d2493e0af52d',
      tsContractJsonSha256: '36972b2ea6707a2f95ec331c1392ec94a47e4675300a31c414c3b6ad03158dbb',
      tsContractDtsSha256: 'a3367bf6f755619122ea2e18f87d2b05253ff5c4b652080d56c802ba7102f807',
    },
    isolatedDeclarations: {
      emittedPslAppPassed: true,
      emittedPslMinimalProbePassed: true,
      directTsContractPassed: false,
      directTsContractErrors: ['TS9010 (explicit type annotation required on defineContract export)', 'TS2883 (leaks internal @prisma/orm-framework, @prisma/orm-family-sql, @prisma/orm-target-postgres, temporal-spec paths)'],
    },
    denoCompile: {
      directDenoCompilePassed: true,
      minimalProbeBinaryMB: 159,
      s9AppImageMB: s9.images.app.mb,
      chirperCompiledImageMB: ceiling.compiledCeiling.imageSizeMB,
      note: 'Direct deno compile succeeded cleanly without patch-prisma-client.ts, while deno bundle -> deno compile hung/OOM-killed when bundling from /tmp; runtime peer dependency @prisma/orm-toolchain inflated compiled binary node_modules payload to 75.62 MB.',
    },
    incrementalDenoCheckMs: {
      baselineNetscriptDenoPrisma7: builds.editLoop['netscript-deno'],
      prisma8MinimalPslEmitted: {
        trials: 10,
        timesMs: [1253.4, 1087.6, 931.8, 884.6, 906.8, 940, 1023.4, 914.4, 922.6, 924],
        p50Ms: 924.0,
        p95Ms: 1087.6,
        minMs: 884.6,
        maxMs: 1253.4,
        meanMs: 978.9,
      },
      prisma8MinimalTsDirectNoIsolatedDecl: {
        trials: 10,
        timesMs: [2230.1, 1646.2, 1615.8, 1545.5, 1427.6, 1707.8, 1442.1, 1374.9, 1448.7, 1427.2],
        p50Ms: 1448.7,
        p95Ms: 1707.8,
        minMs: 1374.9,
        maxMs: 2230.1,
        meanMs: 1586.6,
      },
      prisma8S9ServiceRuntimeClean: {
        trials: 10,
        timesMs: [1879.7, 1908.2, 2053.1, 2082, 2020.7, 2002.5, 1914.5, 1791.7, 1973.7, 2183.5],
        p50Ms: 1973.7,
        p95Ms: 2082.0,
        minMs: 1791.7,
        maxMs: 2183.5,
        meanMs: 1981.0,
      },
      prisma8S9ServiceWithPrismaConfigInImports: {
        trials: 10,
        timesMs: [2039.7, 2112.4, 2092.9, 2099, 1961.4, 2112.4, 2108.9, 2176.7, 2652.8, 3074.5],
        p50Ms: 2108.9,
        p95Ms: 2652.8,
        minMs: 1961.4,
        maxMs: 3074.5,
        meanMs: 2243.1,
      },
      prisma8ChirperHttpPgService: {
        trials: 10,
        timesMs: [2213.3, 2197.5, 2125.4, 2095.6, 2321.6, 2137.6, 2224.6, 2290.1, 2720.9, 2962.4],
        p50Ms: 2213.3,
        p95Ms: 2720.9,
        minMs: 2095.6,
        maxMs: 2962.4,
        meanMs: 2328.9,
      },
    },
    pureJsQueryPlanCompileMicrobench: {
      ormPkPlanAndCompilePerSec: 11858,
      ormPkMsPerCall: 0.084,
      ormPagePlanAndCompilePerSec: 11916,
      ormPageMsPerCall: 0.084,
    },
  },
  trackS9Pg18: {
    methodology: '1.0 app vCPU (cpuset=2) + 4.0 Postgres 18 vCPU (cpuset=4,5,12,13), c=16 (bulk c=4, 100 rows/POST), 5000ms per op via wave1 s9-driver.ts',
    spikePrisma8: {
      correctness: s9.s9.correctness,
      images: s9.images,
      idleAppMemMiB: s9.idleAppMemMiB,
      resources: s9.resources,
      ops: spikeS9Ops,
      bulkAlternatives: s9.bulkAlternatives,
    },
    baselines: {
      'netscript-s9-prisma-pg': extractS9Target('netscript-s9-prisma-pg'),
      'netscript-s9-raw-pg': extractS9Target('netscript-s9-raw-pg'),
      'nestjs-s9-typeorm-pg': extractS9Target('nestjs-s9-typeorm-pg'),
      'encore-s9-sqldb-pg': extractS9Target('encore-s9-sqldb-pg'),
      'laravel-rust-s9-sqlx-pg': extractS9Target('laravel-rust-s9-sqlx-pg'),
    },
  },
  phaseCPg18: {
    scopeNote: 'Executed identical 15-trial cold starts, 3-minute ceiling (100->10,000 RPS), and 5-minute steady (50 RPS) profiles using official chirper-proxy and chirper-k6 images. The 20-minute ramp profile was not run after ceiling saturated at 323.8/363.0 clean RPS; Phase C ramp baselines are included alongside matching ceiling and steady baselines for complete reference.',
    coldstart: {
      spikeSource: coldstart.source,
      spikeCompiled: coldstart.compiled,
      baselineSource: {
        image: 'chirper-netscript-deno-pg:latest',
        imageSizeMB: baseCsSrc.imageSizeMB,
        trials: baseCsSrc.trials,
        totalMs: baseCsSrc.totalMs,
        afterDockerRunMs: baseCsSrc.afterDockerRunMs,
        warmUpMs: baseCsSrc.warmUpMs,
      },
      baselineCompiled: {
        image: 'chirper-netscript-compiled-pg:latest',
        imageSizeMB: baseCsCmp.imageSizeMB,
        trials: baseCsCmp.trials,
        totalMs: baseCsCmp.totalMs,
        afterDockerRunMs: baseCsCmp.afterDockerRunMs,
        warmUpMs: baseCsCmp.warmUpMs,
      },
    },
    spikeCeilingSource: {
      imageSizeMB: ceiling.sourceCeiling.imageSizeMB,
      idleAppMemMiB: ceiling.sourceCeiling.idleAppMemMiB,
      winningWindow: ceiling.sourceCeiling.winningWindow,
      totals: ceiling.sourceCeiling.totals,
      resources: ceiling.sourceCeiling.resources,
      sanityGates: ceiling.sourceCeiling.sanityGates,
    },
    spikeCeilingCompiled: {
      imageSizeMB: ceiling.compiledCeiling.imageSizeMB,
      idleAppMemMiB: ceiling.compiledCeiling.idleAppMemMiB,
      winningWindow: ceiling.compiledCeiling.winningWindow,
      totals: ceiling.compiledCeiling.totals,
      resources: ceiling.compiledCeiling.resources,
      sanityGates: ceiling.compiledCeiling.sanityGates,
    },
    spikeSteadySource: {
      imageSizeMB: steady.imageSizeMB,
      idleAppMemMiB: steady.idleAppMemMiB,
      winningWindow: steady.winningWindow,
      totals: steady.totals,
      resources: steady.resources,
      sanityGates: steady.sanityGates,
    },
    baselines: {
      ceiling: {
        'netscript-deno-pg': findAgg('ceiling', 'netscript-deno-pg'),
        'encore-ts-pg': findAgg('ceiling', 'encore-ts-pg'),
        'laravel-rust-pg': findAgg('ceiling', 'laravel-rust-pg'),
      },
      steady: {
        'netscript-deno-pg': findAgg('steady', 'netscript-deno-pg'),
        'netscript-deno-compiled-pg': findAgg('steady', 'netscript-deno-compiled-pg'),
        'encore-ts-pg': findAgg('steady', 'encore-ts-pg'),
        'laravel-rust-pg': findAgg('steady', 'laravel-rust-pg'),
      },
      rampReference: {
        'netscript-deno-pg': findAgg('ramp', 'netscript-deno-pg'),
        'netscript-deno-compiled-pg': findAgg('ramp', 'netscript-deno-compiled-pg'),
        'encore-ts-pg': findAgg('ramp', 'encore-ts-pg'),
      },
    },
  },
  rfc0006KillCriteriaAudit: {
    issueRefs: ['#313', '#2736'],
    rcChurnEntriesRc1ToRc27: 526,
    rcTransitionsRc1ToRc27: 26,
    criteria: [
      {
        criterion: 'Deno requires vendoring or text patching',
        status: 'PASS',
        evidence: 'Native deno run, deno check, deno compile, and deno-hosted prisma contract emit worked with zero patching/vendoring.',
      },
      {
        criterion: 'Public packages pass without slow types / private imports (isolatedDeclarations)',
        status: 'CONDITIONAL_FAIL_ON_NO_EMIT',
        evidence: 'Emitted contract.d.ts + contract.json passes strict + isolatedDeclarations=true. Direct TS-builder contract.ts FAILS TS9010 + TS2883 (leaks internal @prisma/orm-framework, @prisma/orm-family-sql, @prisma/orm-target-postgres, temporal-spec chunk paths).',
      },
      {
        criterion: 'Native TS inference cost / deno check speed',
        status: 'FAIL',
        evidence: 'Realistic Chirper NetScript service deno check regressed 2.38x (2,213.3 ms vs 930.3 ms p50); TS-direct probe regressed to 1,448.7 ms p50 on 2 models alone.',
      },
      {
        criterion: 'Deterministic canonical contract emit',
        status: 'PASS',
        evidence: 'Repeated prisma contract emit runs produced identical SHA-256 hashes for both contract.json and contract.d.ts.',
      },
      {
        criterion: 'PG18 ORM ergonomics (FOR UPDATE, JSONB, CTE, multi-row insert)',
        status: 'PARTIAL',
        evidence: 'First-class .forUpdate()/.forNoKeyUpdate()/.forShare()/.forKeyShare() works with 0 lost updates; createAndCount/sql.insert fix createMany bottleneck; however JSONB containment has no typed ORM operator (requires fns.raw) and SQL builder lacks CTEs (WITH), window functions (OVER), and UNION/INTERSECT/EXCEPT.',
      },
      {
        criterion: 'Real PG18 performance & RAM lifecycle vs Prisma 7 baseline',
        status: 'FAIL',
        evidence: '2.84x lower 1-vCPU ceiling RPS (323.8 vs 919.9), 2.35x-3.32x slower S9 ORM reads, 2.74x higher S9 RAM (485.3 vs 177 MiB), 2.12x-2.99x slower cold starts.',
      },
      {
        criterion: 'Upstream RC churn & MySQL target status',
        status: 'FAIL_CHURN',
        evidence: '526 breaking/upgrade items across rc.1->rc.27 (cli rc.38 ahead of runtime rc.27); @prisma/orm-mysql has since appeared at rc.27/rc.28 upstream, weakening #313 MySQL-drop premise relative to fixing #2736.',
      },
    ],
  },
};

await Deno.writeTextFile(join(SPIKE_RESULTS_DIR, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log('Wrote summary.json cleanly');
