import '@orpc/effect/extensions/effect';
import '@orpc/effect/extensions/schema';
import { Context, Effect, Layer, Schema } from 'effect';
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/client';
import {
  createEffectClient,
  middlewareGen,
  type WithEffectContext,
} from '@orpc/effect';
import { call, createRouterClient, implement } from '@orpc/server';
import {
  BenchAuthEngine,
  type BenchPrincipal,
  extractBearerToken,
  importHs256Key,
} from '../shared/auth-core.ts';
import { S2InternalContract } from '../shared/contracts-zod.ts';
import { AuthService, CurrentPrincipal } from '../shared/effect-services.ts';
import { getAccessMeta } from '../shared/orpc-meta.ts';
import {
  AuthorIdQueryOrIntSchema,
  EffectAuthorStatsOutputSchema,
  EffectInternalFeedOutputSchema,
  EffectUnreadNotificationsOutputSchema,
} from '../shared/schemas-effect.ts';
import { resolveTraceContext } from '../shared/telemetry.ts';
import { S2InternalContractEffect } from '../stage-b1/contracts-effect.ts';
import { bridgeDomainErrorToORPC } from '../stage-b1/services.ts';
import { createStageAS8App } from '../stage-a/server-s8.ts';
import { createStageB1S8App } from '../stage-b1/server-s8.ts';
import { createStageB2S8App } from '../stage-b2/api-s8.ts';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function benchSequential(
  name: string,
  warmup: number,
  iterations: number,
  fn: (i: number) => Promise<unknown>,
) {
  for (let i = 0; i < warmup; i += 1) {
    await fn(i);
  }
  const latenciesUs: number[] = [];
  const tStart = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    await fn(i);
    latenciesUs.push((performance.now() - t0) * 1000);
  }
  const elapsedMs = performance.now() - tStart;
  latenciesUs.sort((a, b) => a - b);
  const sum = latenciesUs.reduce((a, b) => a + b, 0);
  return {
    name,
    iterations,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    opsPerSec: Number(((iterations / elapsedMs) * 1000).toFixed(2)),
    meanUs: Number((sum / iterations).toFixed(2)),
    p50Us: Number(percentile(latenciesUs, 50).toFixed(2)),
    p99Us: Number(percentile(latenciesUs, 99).toFixed(2)),
  };
}

async function runInProcessMicroBench() {
  const hmacKey = await importHs256Key('wave2-s8-benchmark-secret');
  const authEngine = new BenchAuthEngine({
    hmacKey,
    readerToken: 'tok-reader',
    writerToken: 'tok-writer',
    adminToken: 'tok-admin',
  });

  // ---- Stage A (oRPC v2 + Zod) ----
  interface StageACtx {
    readonly authorization?: string;
    readonly traceparent?: string;
    readonly traceId?: string;
    readonly principal?: BenchPrincipal;
  }
  const implA = implement(S2InternalContract).$context<StageACtx>();
  const authedA = implA.use(async ({ context, procedure, next }) => {
    const access = getAccessMeta(procedure);
    const { traceId } = resolveTraceContext(context.traceparent);
    if (!access || access.authentication === 'none') {
      return await next({ context: { traceId } });
    }
    const token = extractBearerToken(context.authorization);
    const res = await authEngine.authenticateToken(token);
    if (!res.ok) throw new ORPCError('UNAUTHORIZED', { message: res.reason });
    if (access.roles?.length && !authEngine.hasAnyRole(res.principal, access.roles)) {
      throw new ORPCError('FORBIDDEN', { message: 'authz.forbidden' });
    }
    return await next({ context: { principal: res.principal, traceId } });
  });
  const routerA = implA.router({
    feed: authedA.feed.handler(({ input, context }) => ({
      items: Array.from({ length: 20 }, (_, idx) => ({
        id: (input.authorId - 1) * 20 + idx + 1,
        text: `Chirp ${idx + 1} by author${input.authorId}`,
        authorId: input.authorId,
      })),
      traceId: context.traceId!,
      authorized: Boolean(context.principal),
    })),
    authorStats: authedA.authorStats.handler(({ input, context }) => ({
      authorId: input.id,
      username: `author${input.id}`,
      chirpCount: 20,
      followersCount: 100 + input.id * 20,
      likesTotal: 500 + input.id * 40,
      traceId: context.traceId!,
      authorized: Boolean(context.principal),
    })),
    notificationsUnread: authedA.notificationsUnread.handler(({ input, context }) => ({
      authorId: input.authorId,
      unreadCount: (input.authorId % 5) + 3,
      traceId: context.traceId!,
      authorized: Boolean(context.principal),
    })),
  });
  const clientA = createRouterClient(routerA, {
    context: (c: { readonly authorization: string; readonly traceparent: string }) => ({
      authorization: c.authorization,
      traceparent: c.traceparent,
    }),
  });

  // ---- Stage B1 (@orpc/effect + Effect.Schema) ----
  class TraceIdRef extends Context.Service<TraceIdRef, string>()('bench/TraceIdRef') {}
  interface StageB1Ctx extends WithEffectContext<AuthService> {
    readonly authorization?: string;
    readonly traceparent?: string;
  }
  const b1Services = await Effect.runPromise(
    Effect.scoped(Layer.build(AuthService.layer())),
  );

  const implB1 = implement(S2InternalContractEffect).$context<StageB1Ctx>();
  const mwB1 = middlewareGen<StageB1Ctx, WithEffectContext<AuthService | CurrentPrincipal | TraceIdRef>>(
    function* ({ context, procedure, next }) {
      const access = getAccessMeta(procedure);
      const { traceId } = resolveTraceContext(context.traceparent);
      const withTrace = Context.add(context['effect/context'], TraceIdRef, traceId);
      if (!access || access.authentication === 'none') {
        return yield* next({
          context: {
            'effect/context': withTrace as Context.Context<AuthService | CurrentPrincipal | TraceIdRef>,
          },
        });
      }
      const auth = yield* AuthService;
      const principal = yield* auth.authenticateToken(extractBearerToken(context.authorization));
      if (access.roles?.length) yield* auth.authorizeRoles(principal, access.roles);
      return yield* next({
        context: {
          'effect/context': Context.add(withTrace, CurrentPrincipal, principal),
        },
      });
    },
  );
  const authedB1 = implB1.use(mwB1);
  const routerB1 = implB1.router({
    feed: authedB1.feed.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      return {
        items: Array.from({ length: 20 }, (_, idx) => ({
          id: (input.authorId - 1) * 20 + idx + 1,
          text: `Chirp ${idx + 1} by author${input.authorId}`,
          authorId: input.authorId,
        })),
        traceId,
        authorized: Boolean(principal),
      };
    }),
    authorStats: authedB1.authorStats.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      return {
        authorId: input.id,
        username: `author${input.id}`,
        chirpCount: 20,
        followersCount: 100 + input.id * 20,
        likesTotal: 500 + input.id * 40,
        traceId,
        authorized: Boolean(principal),
      };
    }),
    notificationsUnread: authedB1.notificationsUnread.effect(function* (_opts, input) {
      const traceId = yield* TraceIdRef;
      const principal = yield* CurrentPrincipal;
      return {
        authorId: input.authorId,
        unreadCount: (input.authorId % 5) + 3,
        traceId,
        authorized: Boolean(principal),
      };
    }),
  });
  const rawClientB1 = createRouterClient(routerB1, {
    context: (c: { readonly authorization: string; readonly traceparent: string }) => ({
      authorization: c.authorization,
      traceparent: c.traceparent,
      'effect/context': b1Services,
      'effect/wrap': bridgeDomainErrorToORPC,
    }),
  });
  const effectClientB1 = createEffectClient(rawClientB1);
  const runB1 = Effect.runPromiseWith(b1Services);

  // ---- Stage B2 (Pure Effect control: AuthService + Schema + Effect handler, no oRPC) ----
  const decodeFeedInput = Schema.decodeUnknownEffect(Schema.Struct({ authorId: AuthorIdQueryOrIntSchema }));
  const decodeFeedOutput = Schema.encodeUnknownEffect(EffectInternalFeedOutputSchema);
  const decodeStatsInput = Schema.decodeUnknownEffect(Schema.Struct({ id: AuthorIdQueryOrIntSchema }));
  const decodeStatsOutput = Schema.encodeUnknownEffect(EffectAuthorStatsOutputSchema);
  const decodeUnreadInput = Schema.decodeUnknownEffect(Schema.Struct({ authorId: AuthorIdQueryOrIntSchema }));
  const decodeUnreadOutput = Schema.encodeUnknownEffect(EffectUnreadNotificationsOutputSchema);

  const pureFeedEffect = (rawInput: unknown, authorization: string, traceparent: string) =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const principal = yield* auth.authenticateToken(extractBearerToken(authorization));
      yield* auth.authorizeRoles(principal, ['reader']);
      const { traceId } = resolveTraceContext(traceparent);
      const input = yield* decodeFeedInput(rawInput);
      return yield* decodeFeedOutput({
        items: Array.from({ length: 20 }, (_, idx) => ({
          id: (input.authorId - 1) * 20 + idx + 1,
          text: `Chirp ${idx + 1} by author${input.authorId}`,
          authorId: input.authorId,
        })),
        traceId,
        authorized: true,
      });
    });

  const pureStatsEffect = (rawInput: unknown, authorization: string, traceparent: string) =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const principal = yield* auth.authenticateToken(extractBearerToken(authorization));
      yield* auth.authorizeRoles(principal, ['reader']);
      const { traceId } = resolveTraceContext(traceparent);
      const input = yield* decodeStatsInput(rawInput);
      return yield* decodeStatsOutput({
        authorId: input.id,
        username: `author${input.id}`,
        chirpCount: 20,
        followersCount: 100 + input.id * 20,
        likesTotal: 500 + input.id * 40,
        traceId,
        authorized: true,
      });
    });

  const pureUnreadEffect = (rawInput: unknown, authorization: string, traceparent: string) =>
    Effect.gen(function* () {
      const auth = yield* AuthService;
      const principal = yield* auth.authenticateToken(extractBearerToken(authorization));
      yield* auth.authorizeRoles(principal, ['reader']);
      const { traceId } = resolveTraceContext(traceparent);
      const input = yield* decodeUnreadInput(rawInput);
      return yield* decodeUnreadOutput({
        authorId: input.authorId,
        unreadCount: (input.authorId % 5) + 3,
        traceId,
        authorized: true,
      });
    });

  const reqHeaders = {
    authorization: 'Bearer tok-reader',
    traceparent: '00-778899aabbccddeeff00112233445566-1122334455667788-01',
  };
  void COMMON_ERROR_STATUSES;

  const results = [
    await benchSequential('Stage A: direct call(router.feed)', 1000, 5000, (i) =>
      call(routerA.feed, { authorId: (i % 10) + 1 }, { context: reqHeaders })
    ),
    await benchSequential('Stage A: createRouterClient.feed', 1000, 5000, (i) =>
      clientA.feed({ authorId: (i % 10) + 1 }, { context: reqHeaders })
    ),
    await benchSequential('Stage A: 3-hop parallel fanout', 500, 2500, (i) => {
      const authorId = (i % 10) + 1;
      const ctx = { context: reqHeaders };
      return Promise.all([
        clientA.feed({ authorId }, ctx),
        clientA.authorStats({ id: authorId }, ctx),
        clientA.notificationsUnread({ authorId }, ctx),
      ]);
    }),
    await benchSequential('Stage B1: @orpc/effect createRouterClient.feed', 1000, 5000, (i) =>
      rawClientB1.feed({ authorId: (i % 10) + 1 }, { context: reqHeaders })
    ),
    await benchSequential('Stage B1: @orpc/effect createEffectClient.feed', 1000, 5000, (i) =>
      runB1(effectClientB1.feed({ authorId: (i % 10) + 1 }, { context: reqHeaders }))
    ),
    await benchSequential('Stage B1: 3-hop parallel Effect.all fanout', 500, 2500, (i) => {
      const authorId = (i % 10) + 1;
      const ctx = { context: reqHeaders };
      return runB1(
        Effect.all(
          [
            effectClientB1.feed({ authorId }, ctx),
            effectClientB1.authorStats({ id: authorId }, ctx),
            effectClientB1.notificationsUnread({ authorId }, ctx),
          ],
          { concurrency: 'unbounded' },
        ),
      );
    }),
    await benchSequential('Stage B2: Pure Effect Auth+Schema call (feed)', 1000, 5000, (i) =>
      runB1(pureFeedEffect({ authorId: (i % 10) + 1 }, reqHeaders.authorization, reqHeaders.traceparent))
    ),
    await benchSequential('Stage B2: Pure Effect 3-hop parallel Effect.all', 500, 2500, (i) => {
      const authorId = (i % 10) + 1;
      return runB1(
        Effect.all(
          [
            pureFeedEffect({ authorId }, reqHeaders.authorization, reqHeaders.traceparent),
            pureStatsEffect({ id: authorId }, reqHeaders.authorization, reqHeaders.traceparent),
            pureUnreadEffect({ authorId }, reqHeaders.authorization, reqHeaders.traceparent),
          ],
          { concurrency: 'unbounded' },
        ),
      );
    }),
  ];

  return results;
}

async function runDenoCheckTrials() {
  const cwd = new URL('../', import.meta.url).pathname;
  const targets = [
    { label: 'stage-a', files: ['stage-a/main.ts'] },
    { label: 'stage-b1', files: ['stage-b1/main.ts'] },
    { label: 'stage-b2', files: ['stage-b2/main.ts'] },
  ];
  const out: Record<string, {
    trialsMs: number[];
    meanMs: number;
    medianMs: number;
    p95Ms: number;
    minMs: number;
    maxMs: number;
    passed: boolean;
  }> = {};

  for (const target of targets) {
    // 1 warmup run
    await new Deno.Command('deno', {
      args: ['check', '--no-lock', '--unstable-kv', ...target.files],
      cwd,
      stdout: 'piped',
      stderr: 'piped',
    }).output();

    const trialsMs: number[] = [];
    let allPassed = true;
    for (let t = 0; t < 10; t += 1) {
      const t0 = performance.now();
      const res = await new Deno.Command('deno', {
        args: ['check', '--no-lock', '--unstable-kv', ...target.files],
        cwd,
        stdout: 'piped',
        stderr: 'piped',
      }).output();
      trialsMs.push(Number((performance.now() - t0).toFixed(2)));
      if (!res.success) allPassed = false;
    }
    const sorted = [...trialsMs].sort((a, b) => a - b);
    const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    out[target.label] = {
      trialsMs,
      meanMs: Number(mean.toFixed(2)),
      medianMs: Number(percentile(sorted, 50).toFixed(2)),
      p95Ms: Number(percentile(sorted, 95).toFixed(2)),
      minMs: sorted[0],
      maxMs: sorted[sorted.length - 1],
      passed: allPassed,
    };
  }
  return out;
}

async function auditIsolatedDeclarations() {
  const rootDir = new URL('../', import.meta.url).pathname;
  const baseConfig = JSON.parse(await Deno.readTextFile(`${rootDir}deno.json`));
  const isolatedConfigPath = `${rootDir}bench/deno.isolated.tmp.json`;
  const isolatedConfig = {
    ...baseConfig,
    compilerOptions: {
      ...baseConfig.compilerOptions,
      isolatedDeclarations: true,
    },
  };
  await Deno.writeTextFile(isolatedConfigPath, JSON.stringify(isolatedConfig, null, 2));

  const groups = [
    { label: 'shared', files: ['shared/auth-core.ts', 'shared/orpc-meta.ts', 'shared/contracts-zod.ts', 'shared/effect-services.ts', 'shared/schemas-effect.ts', 'shared/openapi-access.ts', 'shared/protocol-guard.ts', 'shared/telemetry.ts'] },
    { label: 'stage-a', files: ['stage-a/server-s8.ts', 'stage-a/server-s10.ts', 'stage-a/server-s2.ts', 'stage-a/main.ts'] },
    { label: 'stage-b1', files: ['stage-b1/contracts-effect.ts', 'stage-b1/services.ts', 'stage-b1/server-s8.ts', 'stage-b1/server-s10.ts', 'stage-b1/server-s2.ts', 'stage-b1/main.ts'] },
    { label: 'stage-b2', files: ['stage-b2/api-s8.ts', 'stage-b2/api-s10.ts', 'stage-b2/api-s2.ts', 'stage-b2/main.ts'] },
  ];

  const report: Record<string, { passed: boolean; errorCount: number; sampleDiagnostics: string[] }> = {};
  try {
    for (const g of groups) {
      const res = await new Deno.Command('deno', {
        args: ['check', '--no-lock', '--config', isolatedConfigPath, '--unstable-kv', ...g.files],
        cwd: rootDir,
        env: { ...Deno.env.toObject(), NO_COLOR: '1' },
        stdout: 'piped',
        stderr: 'piped',
      }).output();
      const stderr = new TextDecoder().decode(res.stderr).replace(/\x1b\[[0-9;]*m/g, '');
      const errorMatches = stderr.match(/TS\d+\s+\[ERROR\]/g) ?? [];
      const lines = stderr
        .split(/\r?\n/)
        .filter((l) => l.includes('TS') || l.includes('at file://'))
        .slice(0, 12);
      report[g.label] = {
        passed: res.success,
        errorCount: errorMatches.length,
        sampleDiagnostics: lines,
      };
    }
  } finally {
    await Deno.remove(isolatedConfigPath).catch(() => {});
  }
  return report;
}

async function auditOpenApiSpecs() {
  const specs: Record<string, unknown> = {};
  for (
    const [label, create] of [
      ['stage-a', createStageAS8App],
      ['stage-b1', createStageB1S8App],
      ['stage-b2', createStageB2S8App],
    ] as const
  ) {
    const app = await create();
    try {
      const res = await app.handler(new Request('http://localhost/api/openapi.json'));
      const doc = (await res.json()) as {
        openapi: string;
        paths: Record<string, Record<string, Record<string, unknown>>>;
        components?: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown> };
      };
      const pathKeys = Object.keys(doc.paths ?? {});
      let opCount = 0;
      let opsWithSecurity = 0;
      let opsWithRoles = 0;
      for (const p of pathKeys) {
        for (const [m, op] of Object.entries(doc.paths[p] ?? {})) {
          if (!['get', 'post', 'put', 'delete', 'patch'].includes(m)) continue;
          opCount += 1;
          if (Array.isArray(op.security) && op.security.length > 0) opsWithSecurity += 1;
          if (Array.isArray(op['x-netscript-roles']) && op['x-netscript-roles'].length > 0) {
            opsWithRoles += 1;
          }
        }
      }
      specs[label] = {
        openapiVersion: doc.openapi,
        pathCount: pathKeys.length,
        paths: pathKeys,
        operationCount: opCount,
        protectedOpsWithSecurity: opsWithSecurity,
        protectedOpsWithXNetscriptRoles: opsWithRoles,
        securitySchemes: Object.keys(doc.components?.securitySchemes ?? {}),
        componentSchemaCount: Object.keys(doc.components?.schemas ?? {}).length,
        adminSecurity: doc.paths['/protected/admin']?.get?.security ?? null,
        adminRolesExtension: doc.paths['/protected/admin']?.get?.['x-netscript-roles'] ?? null,
      };
    } finally {
      await app.dispose();
    }
  }
  return specs;
}

if (import.meta.main) {
  const inProcess = await runInProcessMicroBench();
  const denoCheckTrials = await runDenoCheckTrials();
  const isolatedDeclarations = await auditIsolatedDeclarations();
  const openApiAudit = await auditOpenApiSpecs();

  const out = {
    generatedAt: new Date().toISOString(),
    inProcessMicroBench: inProcess,
    denoCheckTrials,
    isolatedDeclarations,
    openApiAudit,
  };

  const outPath = '/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2/micro-dx.json';
  await Deno.mkdir('/home/agent/projects/laravel-framework-benchmarking-2026/results/spikes/effect-orpc2', {
    recursive: true,
  });
  await Deno.writeTextFile(outPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
