import { assertEquals, assertMatch, assertStringIncludes } from 'jsr:@std/assert@^1.0.12';
import { createORPCClient, ORPCError } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { RouterContractClient } from '@orpc/contract';
import { catchORPCErrorCode, createEffectClient } from '@orpc/effect';
import { S8Contract } from '../shared/contracts-zod.ts';
import { Effect } from 'effect';
import { createStageAS8App } from '../stage-a/server-s8.ts';
import { createStageAS10App } from '../stage-a/server-s10.ts';
import { createStageAS2App } from '../stage-a/server-s2.ts';
import { createStageB1S8App } from '../stage-b1/server-s8.ts';
import { createStageB1S10App } from '../stage-b1/server-s10.ts';
import { createStageB1S2App } from '../stage-b1/server-s2.ts';
import { createStageB2S8App } from '../stage-b2/api-s8.ts';
import { createStageB2S10App } from '../stage-b2/api-s10.ts';
import { createStageB2S2App } from '../stage-b2/api-s2.ts';

async function verifyS8Handler(
  label: string,
  handler: (req: Request) => Promise<Response>,
  opts: { hasRpc: boolean; expectedOpenApiVersion: string },
) {
  const call = (path: string, init?: RequestInit) =>
    handler(new Request(`http://localhost${path}`, init));

  assertEquals((await call('/up')).status, 200, `${label} /up`);
  assertEquals((await call('/public/ping')).status, 200, `${label} /public/ping`);

  // AuthN + AuthZ RBAC parity
  assertEquals((await call('/protected/chirps')).status, 401, `${label} unauth`);
  assertEquals(
    (await call('/protected/chirps', {
      headers: { authorization: 'Bearer bad.jwt.sig' },
    })).status,
    401,
    `${label} bad jwt`,
  );
  assertEquals(
    (await call('/protected/chirps', {
      headers: { authorization: 'Bearer tok-reader' },
    })).status,
    200,
    `${label} reader chirps`,
  );
  assertEquals(
    (await call('/protected/admin', {
      headers: { authorization: 'Bearer tok-reader' },
    })).status,
    403,
    `${label} reader admin`,
  );
  assertEquals(
    (await call('/protected/admin', {
      headers: { authorization: 'Bearer tok-writer' },
    })).status,
    403,
    `${label} writer admin`,
  );
  assertEquals(
    (await call('/protected/admin', {
      headers: { authorization: 'Bearer tok-admin' },
    })).status,
    200,
    `${label} admin`,
  );
  // Auth-before-validation: unauthenticated + invalid JSON body must return 401, not 400
  assertEquals(
    (await call('/protected/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '' }),
    })).status,
    401,
    `${label} auth before validation`,
  );
  assertEquals(
    (await call('/protected/publish', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-reader', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'denied' }),
    })).status,
    403,
    `${label} reader publish`,
  );

  // Issue JWT + SSE + publish + revoke
  const issueRes = await call('/auth/issue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sub: 'usr-test', role: 'reader' }),
  });
  assertEquals(issueRes.status, 200);
  const { token: jwt } = (await issueRes.json()) as { token: string };

  const sseAc = new AbortController();
  const sseRes = await call('/protected/stream', {
    headers: { authorization: `Bearer ${jwt}` },
    signal: sseAc.signal,
  });
  assertEquals(sseRes.status, 200, `${label} sse open`);
  assertMatch(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  const firstChunk = await reader.read();
  assertStringIncludes(dec.decode(firstChunk.value), ': connected');

  const pubRes = await call('/protected/publish', {
    method: 'POST',
    headers: { authorization: 'Bearer tok-writer', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello-sse' }),
  });
  assertEquals(pubRes.status, 200);
  const secondChunk = await reader.read();
  assertStringIncludes(dec.decode(secondChunk.value), 'hello-sse');

  const revRes = await call('/auth/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: jwt }),
  });
  assertEquals(revRes.status, 200);
  const eof = await reader.read();
  assertEquals(eof.done, true, `${label} sse closed on revoke`);
  sseAc.abort();

  assertEquals(
    (await call('/protected/chirps', { headers: { authorization: `Bearer ${jwt}` } })).status,
    401,
    `${label} post-revoke http`,
  );
  assertEquals(
    (await call(`/protected/stream?token=${encodeURIComponent(jwt)}`)).status,
    401,
    `${label} post-revoke query sse`,
  );

  // OpenAPI & Scalar Docs
  const specRes = await call('/api/openapi.json');
  assertEquals(specRes.status, 200, `${label} openapi.json`);
  const spec = await specRes.json() as {
    openapi: string;
    components?: { securitySchemes?: Record<string, unknown> };
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  assertEquals(spec.openapi, opts.expectedOpenApiVersion, `${label} OpenAPI version`);
  assertEquals(Boolean(spec.paths['/protected/chirps']), true, `${label} OpenAPI has /protected/chirps`);
  if (opts.hasRpc) {
    assertEquals(Boolean(spec.components?.securitySchemes?.bearerAuth), true, `${label} OpenAPI bearerAuth scheme`);
    assertEquals(
      spec.paths['/protected/admin']?.get?.['x-netscript-roles'],
      ['admin'],
      `${label} OpenAPI x-netscript-roles`,
    );
    assertEquals(
      spec.paths['/protected/admin']?.get?.security,
      [{ bearerAuth: [] }],
      `${label} OpenAPI admin security`,
    );
    assertEquals(
      spec.paths['/public/ping']?.get?.security,
      [],
      `${label} OpenAPI public empty security`,
    );
  }

  const docsRes = await call('/api/docs');
  assertEquals(docsRes.status, 200, `${label} /api/docs`);
  const docsHtml = await docsRes.text();
  assertStringIncludes(docsHtml, 'Scalar.createApiReference');

  // Protocol Guard + RPC Client Parity (Stage A & B1)
  if (opts.hasRpc) {
    // 1. Missing X-NetScript-RPC-Protocol -> 426 + Vary + CORS
    const noProto = await call('/api/rpc/up', { method: 'POST' });
    assertEquals(noProto.status, 426, `${label} missing protocol -> 426`);
    assertStringIncludes((noProto.headers.get('vary') ?? '').toLowerCase(), 'x-netscript-rpc-protocol');
    assertEquals(noProto.headers.get('access-control-allow-origin'), '*');
    const noProtoBody = await noProto.json() as { json: { code: string; status?: number } };
    assertEquals(noProtoBody.json.code, 'CLIENT_UPGRADE_REQUIRED');
    assertEquals(noProtoBody.json.status, 426);

    // 2. orpc-v1 -> 426
    const v1Proto = await call('/api/rpc/up', {
      method: 'POST',
      headers: { 'x-netscript-rpc-protocol': 'orpc-v1' },
    });
    assertEquals(v1Proto.status, 426);

    // 3. OPTIONS preflight -> 204 (exempt from 426)
    const preflight = await call('/api/rpc/up', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-netscript-rpc-protocol',
      },
    });
    assertEquals(preflight.status, 204, `${label} OPTIONS preflight`);

    // 4. Cross-site top-level navigation GET CSRF -> 403
    const csrfBlocked = await call('/api/rpc/publicPing', {
      method: 'GET',
      headers: {
        'x-netscript-rpc-protocol': 'orpc-v2',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    assertEquals(csrfBlocked.status, 403, `${label} GET CSRF blocked`);

    // 5. Real RPCLink with orpc-v2 header + typed error decoding
    const link = new RPCLink<{ authorization?: string }>({
      origin: 'http://localhost',
      url: '/api/rpc',
      fetch: (url, init) => handler(new Request(url, init)),
      headers: ({ context }) => ({
        'x-netscript-rpc-protocol': 'orpc-v2',
        ...(context?.authorization ? { authorization: context.authorization } : {}),
      }),
    });
    const rpcClient: RouterContractClient<typeof S8Contract, { authorization?: string }> =
      createORPCClient(link);
    const upOut = await rpcClient.up(undefined);
    assertEquals(upOut.ok, true);

    const chirpsOut = await rpcClient.protectedChirps(undefined, {
      context: { authorization: 'Bearer tok-reader' },
    });
    assertEquals(chirpsOut.role, 'reader');

    let caughtForbidden = false;
    try {
      await rpcClient.protectedAdmin(undefined, {
        context: { authorization: 'Bearer tok-reader' },
      });
    } catch (err) {
      if (err instanceof ORPCError && err.code === 'FORBIDDEN') {
        caughtForbidden = true;
      }
    }
    assertEquals(caughtForbidden, true, `${label} RPCLink decodes FORBIDDEN`);

    // Effect client wrapper test
    const effectClient = createEffectClient(rpcClient);
    const recovered = await Effect.runPromise(
      effectClient.protectedAdmin(undefined, {
        context: { authorization: 'Bearer tok-reader' },
      }).pipe(
        catchORPCErrorCode('FORBIDDEN', (e) => Effect.succeed(`caught:${e.code}`)),
      ),
    );
    assertEquals(recovered, 'caught:FORBIDDEN');
  }
}

async function verifyS10Handler(
  label: string,
  handler: (req: Request) => Promise<Response>,
) {
  const call = (path: string, init?: RequestInit) =>
    handler(new Request(`http://localhost${path}`, init));

  assertEquals((await call('/up')).status, 200);
  const badRes = await call('/echo/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: '',
      author: { id: 1, username: 'a', verified: true },
      items: [{
        id: 1,
        text: 'bad',
        tags: [],
        metrics: { likes: 0, reposts: 0 },
        nested: { region: 'mars', flags: [] },
      }],
    }),
  });
  assertEquals(badRes.status === 400 || badRes.status === 422, true, `${label} rejects invalid`);

  const okRes = await call('/echo/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId: 'req-1',
      author: { id: 1, username: 'author1', verified: true },
      items: [{
        id: 2,
        text: 'hello',
        tags: ['s10'],
        metrics: { likes: 5, reposts: 1 },
        nested: { region: 'us', flags: [true] },
      }],
    }),
  });
  assertEquals(okRes.status, 200, `${label} valid echo`);
  const body = await okRes.json() as { ok: boolean; checksum: number; count: number };
  assertEquals(body.ok, true);
  assertEquals(body.count, 1);
  assertEquals(body.checksum, 7);

  const statsRes = await call('/stats');
  assertEquals(statsRes.status, 200);
  const stats = await statsRes.json() as { validatedCount: number; rejectedCount: number };
  assertEquals(stats.validatedCount, 1, `${label} validatedCount`);
  assertEquals(stats.rejectedCount, 1, `${label} rejectedCount`);
}

async function verifyS2Handler(
  label: string,
  handler: (req: Request) => Promise<Response>,
) {
  const call = (path: string, init?: RequestInit) =>
    handler(new Request(`http://localhost${path}`, init));

  assertEquals((await call('/up')).status, 200);
  assertEquals((await call('/bff/dashboard?authorId=1')).status, 401);
  assertEquals(
    (await call('/bff/dashboard?authorId=1', {
      headers: { authorization: 'Bearer bad' },
    })).status,
    401,
  );
  const invalidAuthor = await call('/bff/dashboard?authorId=999', {
    headers: { authorization: 'Bearer tok-reader' },
  });
  assertEquals(invalidAuthor.status === 400 || invalidAuthor.status === 422, true);

  const traceId = 'abcdef0123456789abcdef0123456789';
  const traceparent = `00-${traceId}-0123456789abcdef-01`;
  const r1 = await call('/bff/dashboard?authorId=1', {
    headers: { authorization: 'Bearer tok-reader', traceparent },
  });
  assertEquals(r1.status, 200, `${label} dashboard MISS`);
  assertEquals((r1.headers.get('x-cache') ?? '').toUpperCase(), 'MISS');
  const b1 = await r1.json() as {
    feed: unknown[];
    hops: Array<{ traceId: string; authorized: boolean }>;
  };
  assertEquals(b1.feed.length, 20);
  assertEquals(b1.hops.length, 3);
  assertEquals(b1.hops.every((h) => h.authorized && h.traceId === traceId), true);

  const r2 = await call('/bff/dashboard?authorId=1', {
    headers: { authorization: 'Bearer tok-reader' },
  });
  assertEquals((r2.headers.get('x-cache') ?? '').toUpperCase(), 'HIT');

  const inv = await call('/bff/invalidate', {
    method: 'POST',
    headers: { authorization: 'Bearer tok-reader', 'content-type': 'application/json' },
    body: JSON.stringify({ authorId: 1 }),
  });
  assertEquals(inv.status, 200);

  const r3 = await call('/bff/dashboard?authorId=1', {
    headers: { authorization: 'Bearer tok-reader' },
  });
  assertEquals((r3.headers.get('x-cache') ?? '').toUpperCase(), 'MISS');

  const rBypass = await call('/bff/dashboard?authorId=1&bypassCache=1', {
    headers: { authorization: 'Bearer tok-reader', traceparent },
  });
  assertEquals((rBypass.headers.get('x-cache') ?? '').toUpperCase(), 'BYPASS');
}

Deno.test('Stage A S8, S10, S2 parity + rate limit', async () => {
  const s8 = await createStageAS8App();
  try {
    await verifyS8Handler('StageA', s8.handler, {
      hasRpc: true,
      expectedOpenApiVersion: '3.2.0',
    });
  } finally {
    await s8.dispose();
  }

  // Verify GCRA 429 + Retry-After
  const s8Limited = await createStageAS8App({ rateLimitPerMin: 2 });
  try {
    const req = () =>
      s8Limited.handler(
        new Request('http://localhost/protected/chirps', {
          headers: { authorization: 'Bearer tok-reader' },
        }),
      );
    assertEquals((await req()).status, 200);
    assertEquals((await req()).status, 200);
    const third = await req();
    assertEquals(third.status, 429);
    assertEquals(Number(third.headers.get('retry-after')) >= 1, true);
  } finally {
    await s8Limited.dispose();
  }

  const s10 = await createStageAS10App({ otelEnabled: false });
  try {
    await verifyS10Handler('StageA', s10.handler);
  } finally {
    await s10.dispose();
  }

  const s2 = await createStageAS2App();
  try {
    await verifyS2Handler('StageA', s2.handler);
  } finally {
    await s2.dispose();
  }
});

Deno.test('Stage B1 (@orpc/effect) S8, S10, S2 parity + rate limit', async () => {
  const s8 = await createStageB1S8App();
  try {
    await verifyS8Handler('StageB1', s8.handler, {
      hasRpc: true,
      expectedOpenApiVersion: '3.2.0',
    });
  } finally {
    await s8.dispose();
  }

  const s8Limited = await createStageB1S8App({ rateLimitPerMin: 2 });
  try {
    const req = () =>
      s8Limited.handler(
        new Request('http://localhost/protected/chirps', {
          headers: { authorization: 'Bearer tok-reader' },
        }),
      );
    assertEquals((await req()).status, 200);
    assertEquals((await req()).status, 200);
    const third = await req();
    assertEquals(third.status, 429);
    assertEquals(Number(third.headers.get('retry-after')) >= 1, true);
  } finally {
    await s8Limited.dispose();
  }

  const s10 = await createStageB1S10App({ otelEnabled: false });
  try {
    await verifyS10Handler('StageB1', s10.handler);
  } finally {
    await s10.dispose();
  }

  const s2 = await createStageB1S2App();
  try {
    await verifyS2Handler('StageB1', s2.handler);
  } finally {
    await s2.dispose();
  }
});

Deno.test('Stage B2 (Pure Effect HttpApi) S8, S10, S2 parity', async () => {
  const s8 = await createStageB2S8App();
  try {
    await verifyS8Handler('StageB2', s8.handler, {
      hasRpc: false,
      expectedOpenApiVersion: '3.1.0',
    });
  } finally {
    await s8.dispose();
  }

  const s10 = await createStageB2S10App({ otelEnabled: false });
  try {
    await verifyS10Handler('StageB2', s10.handler);
  } finally {
    await s10.dispose();
  }

  const s2 = await createStageB2S2App();
  try {
    await verifyS2Handler('StageB2', s2.handler);
  } finally {
    await s2.dispose();
  }
});

Deno.test('Stage A, B1, B2 OTLP traceparent export verification', async () => {
  const collected: Array<{ traceId?: string; name?: string }> = [];
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    if (req.method === 'POST' && new URL(req.url).pathname === '/v1/traces') {
      const doc = (await req.json()) as {
        resourceSpans?: Array<{
          scopeSpans?: Array<{
            spans?: Array<{ traceId?: string; name?: string }>;
          }>;
        }>;
      };
      for (const rs of doc.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const sp of ss.spans ?? []) {
            collected.push({ traceId: sp.traceId, name: sp.name });
          }
        }
      }
      return Response.json({ partialSuccess: {} });
    }
    return new Response('Not Found', { status: 404 });
  });

  const port = (server.addr as Deno.NetAddr).port;
  const endpoint = `http://127.0.0.1:${port}`;
  const tracePrefix = '778899aabbccddeeff001122';
  const traceparent = `00-${tracePrefix}00000001-1122334455667788-01`;

  try {
    for (
      const [label, create] of [
        ['StageA', createStageAS10App],
        ['StageB1', createStageB1S10App],
        ['StageB2', createStageB2S10App],
      ] as const
    ) {
      collected.length = 0;
      const app = await create({ otelEnabled: true, otelEndpoint: endpoint, serviceName: label });
      try {
        const res = await app.handler(
          new Request('http://localhost/echo/validate', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              traceparent,
            },
            body: JSON.stringify({
              requestId: `trace-${label}`,
              author: { id: 1, username: 'alice', verified: true },
              items: [{
                id: 1,
                text: 'hello',
                tags: ['a'],
                metrics: { likes: 2, reposts: 0 },
                nested: { region: 'eu', flags: [true] },
              }],
            }),
          }),
        );
        assertEquals(res.status, 200, `${label} OTLP echo validate status`);
        // Export interval is 100ms; dispose flushes OtlpTracer as well
      } finally {
        await app.dispose();
      }
      const matched = collected.filter((sp) => (sp.traceId ?? '').toLowerCase().startsWith(tracePrefix));
      assertEquals(
        matched.length >= 1,
        true,
        `${label} expected >=1 exported span matching traceparent prefix, got ${JSON.stringify(collected)}`,
      );
      if (label === 'StageB1') {
        assertEquals(
          matched.some((sp) => sp.name === 'orpc.echo.validate'),
          true,
          `StageB1 expected child span 'orpc.echo.validate', got ${JSON.stringify(matched)}`,
        );
      }
      if (label === 'StageB2') {
        assertEquals(
          matched.some((sp) => sp.name === 'effect.httpapi.echo.validate'),
          true,
          `StageB2 expected child span 'effect.httpapi.echo.validate', got ${JSON.stringify(matched)}`,
        );
      }
    }
  } finally {
    await server.shutdown();
  }
});
