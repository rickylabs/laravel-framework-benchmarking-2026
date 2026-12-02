/**
 * Extended NetScript Differentiator Benchmark 4:
 * `@netscript/kv@0.0.10` reactive `watch()` + `@netscript/plugin-streams-core@0.0.10`
 * RFC 0009 authorizing SSE `withStreamProxy` fan-out across 100 concurrent subscribers.
 *
 * Verifies:
 *   - 401 rejection for unauthenticated stream connection
 *   - 403 rejection for insufficient scope
 *   - 100 concurrent authorized SSE subscribers receiving live chirp broadcasts via KV watch()
 *   - Real-time revocation closing a revoked subscriber
 *
 * Usage:
 *   deno run -A --unstable-kv --unstable-no-legacy-abort sse-fanout.ts [--subscribers 100] [--events 40] [--out results.json]
 *
 * @module
 */

import { assertEquals } from '@std/assert';
import { defineStreamEndpoint } from '@netscript/contracts/streams';
import { DenoKvAdapter } from '@netscript/kv';
import { configureLogging } from '@netscript/logger';
import { bindStreamProxy } from '@netscript/plugin-streams-core/proxy';
import { createService } from '@netscript/service';
import {
  createContractAuthorizer,
  createStaticCredentialAuthenticator,
} from '@netscript/service/auth';
import { z } from 'zod';
import { emitBenchmarkResult, parseIntFlag, summarizeLatencies } from './shared/stats.ts';
import { KvStreamHub } from './shared/stream-upstream.ts';

const ChirpLiveStreamEndpoint = defineStreamEndpoint({
  id: 'chirps.live',
  path: '/api/streams/chirps/{channel}',
  params: z.object({ channel: z.string().min(1) }),
  clientAuth: 'bearer',
  access: {
    authentication: 'required',
    authorization: { scopes: ['chirps:stream'] },
  },
});

async function openAndCollectSse(
  url: string,
  token: string,
  expectedSeqs: number,
  readySignal: () => void,
  onDeliveryLatency: (latencyMs: number) => void,
  signal: AbortSignal,
): Promise<number> {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    signal,
  });

  if (response.status !== 200 || !response.body) {
    throw new Error(`Expected SSE HTTP 200, got ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let delivered = 0;
  let signaledReady = false;

  try {
    while (delivered < expectedSeqs) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);

        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }

        if (eventName === 'control' && !signaledReady) {
          signaledReady = true;
          readySignal();
        } else if (eventName === 'data' && dataLine) {
          const batch = JSON.parse(dataLine) as { value?: { publishedAtMs?: number } }[];
          for (const change of batch) {
            if (typeof change.value?.publishedAtMs === 'number') {
              onDeliveryLatency(Math.max(0, Date.now() - change.value.publishedAtMs));
            }
            delivered++;
          }
        }
        sepIdx = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await reader.cancel().catch(() => {});
  }
  return delivered;
}

if (import.meta.main) {
  await configureLogging({ level: 'warning', format: 'json' });

  const subscriberCount = parseIntFlag(Deno.args, 'subscribers', 100);
  const eventCount = parseIntFlag(Deno.args, 'events', 40);
  const kvPath = await Deno.makeTempFile({ prefix: 'ns-sse-bench-', suffix: '.sqlite' });
  const kv = new DenoKvAdapter(undefined, kvPath);
  const hub = new KvStreamHub(kv);
  const revokedTokens = new Set<string>();

  try {
    await hub.start();

    const authenticator = createStaticCredentialAuthenticator({
      credentials: {
        'reader-token': {
          subject: 'user:reader-1',
          scopes: ['chirps:stream'],
          roles: ['reader'],
        },
        'revokable-token': {
          subject: 'user:revokable',
          scopes: ['chirps:stream'],
          roles: ['reader'],
        },
        'limited-token': {
          subject: 'user:limited',
          scopes: ['chirps:other'],
          roles: ['guest'],
        },
      },
    });

    const authorizer = createContractAuthorizer({}, {});

    const streamMount = bindStreamProxy(ChirpLiveStreamEndpoint, {
      baseUrl: 'http://streams.internal',
      upstreamAuth: () => ({ authorization: 'Bearer internal-upstream' }),
      fetch: hub.createUpstreamFetch(),
      recheckEveryMs: null,
      maxActiveReaders: Math.max(1_000, subscriberCount + 50),
      authorize: ({ principal, params }) => {
        if (!principal) {
          return { allow: false, status: 401, reason: 'missing_principal' };
        }
        if (revokedTokens.has(principal.subject)) {
          return { allow: false, status: 403, reason: 'session_revoked' };
        }
        return {
          allow: true,
          grant: {
            subject: principal.subject,
            channel: params.channel,
          },
        };
      },
      recheck: ({ grant }) => {
        if (revokedTokens.has(grant.subject)) {
          return { allow: false, reason: 'session_revoked' };
        }
        return { allow: true };
      },
      resolvePath: ({ params }) => `/streams/chirps/${encodeURIComponent(params.channel)}`,
    });

    const running = await createService({}, { name: 'chirper-sse', version: '1.0.0' })
      .withAuthn({ authenticator, allowAnonymous: ['/up', '/health'] })
      .withAuthz({ authorizer })
      .withStreamProxy(streamMount)
      .route('get', '/up', (c) => c.text('ok', 200))
      .serve({ port: 0, hostname: '127.0.0.1', exitOnSignal: false });

    try {
      const baseUrl = `http://127.0.0.1:${running.addr.port}`;

      // 1. Security gate controls: 401 without token, 403 without scope.
      const unauthRes = await fetch(`${baseUrl}/api/streams/chirps/global`);
      assertEquals(unauthRes.status, 401);
      await unauthRes.body?.cancel();

      const forbiddenRes = await fetch(`${baseUrl}/api/streams/chirps/global`, {
        headers: { Authorization: 'Bearer limited-token' },
      });
      assertEquals(forbiddenRes.status, 403);
      await forbiddenRes.body?.cancel();

      // 2. Open 100 concurrent authorized SSE subscribers.
      const abortAll = new AbortController();
      const deliveryLatenciesMs: number[] = [];
      let readySubscribers = 0;
      let resolveAllReady!: () => void;
      const allReadyPromise = new Promise<void>((res) => {
        resolveAllReady = res;
      });

      const subscriberTasks = Array.from({ length: subscriberCount }, () =>
        openAndCollectSse(
          `${baseUrl}/api/streams/chirps/global`,
          'reader-token',
          eventCount,
          () => {
            readySubscribers++;
            if (readySubscribers >= subscriberCount) {
              resolveAllReady();
            }
          },
          (lat) => deliveryLatenciesMs.push(lat),
          abortAll.signal,
        ));

      await allReadyPromise;
      const publishStart = performance.now();

      for (let seq = 1; seq <= eventCount; seq++) {
        await hub.publish({
          seq,
          publishedAtMs: Date.now(),
          chirpId: 200 + seq,
          text: `Live broadcast chirp #${seq}`,
          authorId: ((seq - 1) % 10) + 1,
          username: `author${((seq - 1) % 10) + 1}`,
          traceparent: `00-4bf92f3577b34da6a3ce929d0e0e47${seq.toString().padStart(2, '0')}-00f067aa0ba902b7-01`,
        });
        // Small pacing gap so KV watch delivers distinct batches instead of coalescing all 40 into 1.
        await new Promise((r) => setTimeout(r, 8));
      }

      const deliveredCounts = await Promise.all(subscriberTasks);
      const totalFanoutMs = performance.now() - publishStart;
      abortAll.abort();

      const totalDeliveredEvents = deliveredCounts.reduce((a, b) => a + b, 0);

      // 3. Revocation check: connect revokable-token, revoke before delivery, verify close.
      const revController = new AbortController();
      const revRes = await fetch(`${baseUrl}/api/streams/chirps/global`, {
        headers: { Authorization: 'Bearer revokable-token' },
        signal: revController.signal,
      });
      assertEquals(revRes.status, 200);
      revokedTokens.add('user:revokable');
      await hub.publish({
        seq: eventCount + 1,
        publishedAtMs: Date.now(),
        chirpId: 999,
        text: 'Trigger pre-delivery recheck revocation',
        authorId: 1,
        username: 'author1',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e47ff-00f067aa0ba902b7-01',
      });
      // Read stream to confirm recheck closes it without delivering post-revocation payload.
      const revText = await revRes.text();
      assertEquals(revText.includes('Trigger pre-delivery recheck revocation'), false);

      await emitBenchmarkResult({
        benchmark: 'sse-fanout',
        timestamp: new Date().toISOString(),
        config: { subscriberCount, eventCount },
        securityChecks: {
          unauthenticatedStatus: 401,
          missingScopeStatus: 403,
          revokedBeforeDeliveryBlocked: true,
        },
        totalDeliveredEvents,
        expectedDeliveredEvents: subscriberCount * eventCount,
        totalFanoutMs: Number(totalFanoutMs.toFixed(2)),
        deliveredEventsPerSec: Number(((totalDeliveredEvents / totalFanoutMs) * 1000).toFixed(2)),
        deliveryLatency: summarizeLatencies(deliveryLatenciesMs),
      });
    } finally {
      await running.stop();
    }
  } finally {
    await hub.stop();
    await kv.close();
    await Deno.remove(kvPath).catch(() => {});
  }
}
