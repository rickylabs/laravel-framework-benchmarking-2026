export type BenchRole = 'reader' | 'writer' | 'admin';

export interface BenchPrincipal {
  readonly subject: string;
  readonly role: BenchRole;
  readonly roles: readonly string[];
  readonly rawToken: string;
}

export interface AccessPolicyMeta {
  readonly authentication: 'none' | 'required';
  readonly roles?: readonly BenchRole[];
  readonly allowQueryToken?: boolean;
}

export interface RateLimitMeta {
  readonly limit: number;
  readonly windowMs: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') +
    '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function rolesForRole(role: BenchRole): readonly string[] {
  if (role === 'admin') return ['admin', 'writer', 'reader'];
  if (role === 'writer') return ['writer', 'reader'];
  return ['reader'];
}

export async function importHs256Key(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signHs256Jwt(
  key: CryptoKey,
  sub: string,
  role: BenchRole,
): Promise<string> {
  const header = encodeBase64Url(textEncoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = encodeBase64Url(
    textEncoder.encode(JSON.stringify({ sub, role, iat: nowSec, exp: nowSec + 3600 })),
  );
  const signingInput = `${header}.${payload}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, textEncoder.encode(signingInput)),
  );
  return `${signingInput}.${encodeBase64Url(sig)}`;
}

export async function verifyHs256Jwt(
  key: CryptoKey,
  token: string,
): Promise<{ readonly sub: string; readonly role: BenchRole } | null> {
  const firstDot = token.indexOf('.');
  if (firstDot <= 0) return null;
  const secondDot = token.indexOf('.', firstDot + 1);
  if (secondDot <= firstDot + 1 || token.indexOf('.', secondDot + 1) !== -1) return null;

  const headerB64 = token.slice(0, firstDot);
  const payloadB64 = token.slice(firstDot + 1, secondDot);
  const sigB64 = token.slice(secondDot + 1);
  if (!sigB64) return null;

  try {
    const sigBytes = decodeBase64Url(sigB64);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes as BufferSource,
      textEncoder.encode(`${headerB64}.${payloadB64}`),
    );
    if (!valid) return null;

    const header = JSON.parse(textDecoder.decode(decodeBase64Url(headerB64))) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const payload = JSON.parse(textDecoder.decode(decodeBase64Url(payloadB64))) as {
      sub?: unknown;
      role?: unknown;
      exp?: unknown;
    };
    if (typeof payload.sub !== 'string' || !payload.sub) return null;
    if (payload.role !== 'reader' && payload.role !== 'writer' && payload.role !== 'admin') {
      return null;
    }
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return { sub: payload.sub, role: payload.role };
  } catch {
    return null;
  }
}

export function extractBearerToken(
  authorizationHeader: string | string[] | null | undefined,
  queryToken?: string | null,
): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (raw) {
    const trimmed = raw.trim();
    if (trimmed.length > 7 && trimmed.slice(0, 7).toLowerCase() === 'bearer ') {
      const tok = trimmed.slice(7).trim();
      return tok.length > 0 ? tok : null;
    }
    return null;
  }
  return queryToken && queryToken.length > 0 ? queryToken : null;
}

export function parseQueryTokenFromUrl(url: string): string | null {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return null;
  const params = new URLSearchParams(url.slice(qIdx + 1));
  const tok = params.get('token');
  return tok && tok.length > 0 ? tok : null;
}

export type AuthVerifyResult =
  | { readonly ok: true; readonly principal: BenchPrincipal }
  | { readonly ok: false; readonly reason: string };

export interface S8StatsSnapshot {
  readonly authorizedRequests: number;
  readonly rejected401: number;
  readonly rejected403: number;
  readonly activeStreams: number;
  readonly revokedCount: number;
}

export interface StreamSubscriber {
  readonly send: (frame: string) => void;
  readonly close: () => void;
}

export class BenchAuthEngine {
  readonly hmacKey: CryptoKey;
  readonly staticPrincipals: ReadonlyMap<string, Omit<BenchPrincipal, 'rawToken'>>;
  readonly revokedTokens: Set<string> = new Set();
  readonly streamsByToken: Map<string, Set<StreamSubscriber>> = new Map();
  authorizedRequests = 0;
  rejected401 = 0;
  rejected403 = 0;
  activeStreams = 0;
  publishSeq = 0;

  constructor(options: {
    readonly hmacKey: CryptoKey;
    readonly readerToken: string;
    readonly writerToken: string;
    readonly adminToken: string;
  }) {
    this.hmacKey = options.hmacKey;
    this.staticPrincipals = new Map<string, Omit<BenchPrincipal, 'rawToken'>>([
      [
        options.readerToken,
        { subject: 'usr-reader', role: 'reader', roles: rolesForRole('reader') },
      ],
      [
        options.writerToken,
        { subject: 'usr-writer', role: 'writer', roles: rolesForRole('writer') },
      ],
      [
        options.adminToken,
        { subject: 'usr-admin', role: 'admin', roles: rolesForRole('admin') },
      ],
    ]);
  }

  async authenticateToken(token: string | null): Promise<AuthVerifyResult> {
    if (!token) {
      return { ok: false, reason: 'auth.missing-token' };
    }
    if (this.revokedTokens.has(token)) {
      return { ok: false, reason: 'auth.token-revoked' };
    }
    const staticMatch = this.staticPrincipals.get(token);
    if (staticMatch) {
      return {
        ok: true,
        principal: {
          subject: staticMatch.subject,
          role: staticMatch.role,
          roles: staticMatch.roles,
          rawToken: token,
        },
      };
    }
    const verified = await verifyHs256Jwt(this.hmacKey, token);
    if (!verified) {
      return { ok: false, reason: 'auth.invalid-jwt' };
    }
    return {
      ok: true,
      principal: {
        subject: verified.sub,
        role: verified.role,
        roles: rolesForRole(verified.role),
        rawToken: token,
      },
    };
  }

  hasAnyRole(principal: BenchPrincipal, required: readonly BenchRole[]): boolean {
    for (let i = 0; i < required.length; i += 1) {
      if (principal.roles.includes(required[i])) return true;
    }
    return false;
  }

  revoke(token: string): void {
    this.revokedTokens.add(token);
    const subs = this.streamsByToken.get(token);
    if (subs) {
      for (const sub of [...subs]) {
        sub.close();
      }
    }
  }

  publish(text: string): number {
    const seq = ++this.publishSeq;
    const frame = `id: ${seq}\ndata: ${JSON.stringify({ seq, text })}\n\n`;
    for (const [token, subs] of [...this.streamsByToken.entries()]) {
      if (this.revokedTokens.has(token)) continue;
      for (const sub of [...subs]) {
        sub.send(frame);
      }
    }
    return seq;
  }

  createSseStream(rawToken: string, signal?: AbortSignal): ReadableStream<Uint8Array> {
    let subscriber: StreamSubscriber | undefined;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (subscriber) {
        const set = this.streamsByToken.get(rawToken);
        if (set) {
          set.delete(subscriber);
          if (set.size === 0) this.streamsByToken.delete(rawToken);
        }
        this.activeStreams = Math.max(0, this.activeStreams - 1);
        subscriber = undefined;
      }
    };

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(textEncoder.encode(': connected\n\n'));
        subscriber = {
          send: (frame: string) => {
            if (closed) return;
            try {
              controller.enqueue(textEncoder.encode(frame));
            } catch {
              cleanup();
            }
          },
          close: () => {
            if (closed) return;
            cleanup();
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
        };
        let set = this.streamsByToken.get(rawToken);
        if (!set) {
          set = new Set();
          this.streamsByToken.set(rawToken, set);
        }
        set.add(subscriber);
        this.activeStreams += 1;

        signal?.addEventListener(
          'abort',
          () => {
            subscriber?.close();
          },
          { once: true },
        );
      },
      cancel: () => {
        cleanup();
      },
    });
  }

  stats(): S8StatsSnapshot {
    return {
      authorizedRequests: this.authorizedRequests,
      rejected401: this.rejected401,
      rejected403: this.rejected403,
      activeStreams: this.activeStreams,
      revokedCount: this.revokedTokens.size,
    };
  }
}

export interface GcraDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

/**
 * In-memory GCRA rolling-quota rate limiter matching RFC 0008 semantics
 * (`withProcedureRateLimit` in RFC 0012 Stage 2).
 */
export class GcraRateLimiter {
  private readonly tatByKey = new Map<string, number>();

  consume(key: string, limit: number, windowMs: number, nowMs = Date.now()): GcraDecision {
    const emissionInterval = windowMs / limit;
    const delayTolerance = windowMs - emissionInterval;
    const prevTat = this.tatByKey.get(key) ?? nowMs;
    const tat = Math.max(prevTat, nowMs);
    const allowAt = tat - delayTolerance;

    if (nowMs < allowAt) {
      const retryAfterSeconds = Math.max(1, Math.ceil((allowAt - nowMs) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    const nextTat = tat + emissionInterval;
    this.tatByKey.set(key, nextTat);
    const remaining = Math.max(
      0,
      Math.floor((nowMs + delayTolerance - nextTat) / emissionInterval),
    );
    return { allowed: true, remaining, retryAfterSeconds: 0 };
  }
}
