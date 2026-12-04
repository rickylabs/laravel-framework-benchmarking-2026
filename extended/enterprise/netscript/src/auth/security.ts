/**
 * Authentication, token revocation, OTLP HTTP tracing middleware, and error/header
 * normalization on `@netscript/service`.
 *
 * @module
 */

import { createHash } from 'node:crypto';
import {
  type AuthenticatorPort,
  createCachedAuthenticator,
  createStaticCredentialAuthenticator,
  type StaticCredentialPrincipal,
} from '@netscript/service/auth';
import type { ServiceMiddleware } from '@netscript/service';
import { sha256Hex } from '../config.ts';
import type { EnterpriseRedisCoordinator } from '../redis/client.ts';
import type { ActiveTraceContext, OtlpTraceRecorder } from '../telemetry/otlp.ts';

export interface ResponseMetaCarrier {
  readonly headers: Record<string, string>;
  statusOverride?: number;
}

export function extractBearerToken(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export function createRevocationAwareAuthenticator(
  credentials: Readonly<Record<string, StaticCredentialPrincipal>>,
  redis: EnterpriseRedisCoordinator,
): AuthenticatorPort {
  const staticAuth = createStaticCredentialAuthenticator({ credentials });
  const base: AuthenticatorPort = {
    async authenticate(request) {
      const token = extractBearerToken(request.header('authorization'));
      if (!token) {
        return { ok: false, reason: 'missing-token' };
      }
      const hash = await sha256Hex(token);
      if (await redis.isTokenRevoked(hash)) {
        return { ok: false, reason: 'token-revoked' };
      }
      return await staticAuth.authenticate(request);
    },
  };

  if (Deno.env.get('AUTH_CACHE') === '1') {
    const hashToToken = new Map<string, string>();
    for (const token of Object.keys(credentials)) {
      const digest = createHash('sha256').update(token).digest('hex');
      hashToToken.set(digest, token);
    }
    return createCachedAuthenticator(base, {
      ttlMs: 30_000,
      maxEntries: 4096,
      subscribeRevocation: (listener) =>
        redis.subscribeRevocations((hash) => {
          const token = hashToToken.get(hash);
          if (token) {
            listener({ type: 'token', token, scheme: 'bearer' });
          } else {
            listener({ type: 'all' });
          }
        }),
    });
  }

  return base;
}

/**
 * Installs OTLP SERVER span recording + response header propagation + contract-compliant
 * error code normalization (`401`/`403` `code`, `400` Zod schema failure -> `422 VALIDATION_ERROR`).
 */
export function createEnterpriseHttpMiddleware(
  tracer: OtlpTraceRecorder,
): ServiceMiddleware {
  return async (c, next) => {
    const responseMeta: ResponseMetaCarrier = { headers: {} };
    c.set('responseMeta', responseMeta);

    const reqPath = c.req.path;
    const isHealthOrSpec = reqPath === '/up' || reqPath.startsWith('/health') ||
      reqPath === '/api/openapi.json';

    const span = isHealthOrSpec
      ? null
      : tracer.startChild({
        traceparent: c.req.header('traceparent'),
        tracestate: c.req.header('tracestate'),
      });
    if (span) {
      c.set('activeTrace', span.context satisfies ActiveTraceContext);
    }

    let caughtError: unknown;
    try {
      await next();
    } catch (err) {
      caughtError = err;
    } finally {
      if (span) {
        tracer.recordSpan({
          context: span.context,
          parentSpanId: span.parentSpanId,
          name: `${c.req.method} ${reqPath}`,
          kind: 2,
          startNs: span.startNs,
          attributes: {
            'http.request.method': c.req.method,
            'url.path': reqPath,
            'http.response.status_code': caughtError ? 500 : c.res.status,
          },
          errorMessage: caughtError instanceof Error
            ? caughtError.message
            : caughtError
            ? String(caughtError)
            : undefined,
        });
      }
    }

    if (caughtError !== undefined) {
      throw caughtError;
    }

    const res = c.res;
    const status = responseMeta.statusOverride ?? res.status;

    // Normalize authn/authz (error -> code) and oRPC Zod input BAD_REQUEST (400 -> 422 VALIDATION_ERROR).
    if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 404 || res.status === 409 || res.status === 422 || res.status === 429) {
      const ct = (res.headers.get('content-type') ?? '').toLowerCase();
      if (ct.includes('application/json')) {
        const text = await res.text();
        let outStatus = status;
        let outBody = text;
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (res.status === 401 && !parsed.code) {
            parsed.code = 'UNAUTHORIZED';
            outBody = JSON.stringify(parsed);
          } else if (res.status === 403 && !parsed.code) {
            parsed.code = 'FORBIDDEN';
            outBody = JSON.stringify(parsed);
          } else if (res.status === 400 && (parsed.code === 'BAD_REQUEST' || !parsed.code)) {
            outStatus = 422;
            parsed.code = 'VALIDATION_ERROR';
            parsed.status = 422;
            outBody = JSON.stringify(parsed);
          } else if (!parsed.code) {
            parsed.code = res.status === 404
              ? 'NOT_FOUND'
              : res.status === 409
              ? 'IDEMPOTENCY_CONFLICT'
              : res.status === 422
              ? 'VALIDATION_ERROR'
              : res.status === 429
              ? 'RATE_LIMITED'
              : 'ERROR';
            outBody = JSON.stringify(parsed);
          }
        } catch {
          // Leave non-JSON payload untouched.
        }
        const headers = new Headers(res.headers);
        headers.delete('content-length');
        for (const [k, v] of Object.entries(responseMeta.headers)) {
          headers.set(k, v);
        }
        c.res = new Response(outBody, { status: outStatus, headers });
        return;
      }
    }

    if (Object.keys(responseMeta.headers).length > 0 || responseMeta.statusOverride !== undefined) {
      const headers = new Headers(res.headers);
      headers.delete('content-length');
      for (const [k, v] of Object.entries(responseMeta.headers)) {
        headers.set(k, v);
      }
      c.res = new Response(res.body, {
        status,
        statusText: res.statusText,
        headers,
      });
    }
  };
}
