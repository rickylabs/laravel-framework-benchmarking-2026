import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type AuthenticatorPort,
  type AuthnRequest,
  type AuthnResult,
  createCachedAuthenticator,
  createCompositeAuthenticator,
  createScopeAuthorizer,
  createStaticCredentialAuthenticator,
  type MatchAwareAuthorizerPort,
} from '@netscript/service/auth';

export type BenchRole = 'reader' | 'writer' | 'admin';

export const streamQueryTokenStorage = new AsyncLocalStorage<string | undefined>();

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
    new TextEncoder().encode(secret),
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
  const enc = new TextEncoder();
  const header = encodeBase64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = encodeBase64Url(
    enc.encode(JSON.stringify({ sub, role, iat: nowSec, exp: nowSec + 3600 })),
  );
  const signingInput = `${header}.${payload}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(signingInput)));
  return `${signingInput}.${encodeBase64Url(sig)}`;
}

async function verifyHs256Jwt(
  key: CryptoKey,
  token: string,
): Promise<{ readonly sub: string; readonly role: BenchRole } | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;
  try {
    const enc = new TextEncoder();
    const sigBytes = decodeBase64Url(sigB64);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes as BufferSource,
      enc.encode(`${headerB64}.${payloadB64}`),
    );
    if (!valid) return null;

    const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(headerB64))) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(payloadB64))) as {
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

export function extractRequestToken(req: Pick<AuthnRequest, 'header'>): string | null {
  const auth = req.header('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
    return null;
  }
  const queryToken = streamQueryTokenStorage.getStore();
  return queryToken && queryToken.length > 0 ? queryToken : null;
}

export function createS8Authenticator(options: {
  readonly readerToken: string;
  readonly writerToken: string;
  readonly adminToken: string;
  readonly hmacKey: CryptoKey;
  readonly revokedTokens: ReadonlySet<string>;
  readonly enableCache?: boolean;
  readonly onRevokerReady?: (revokeToken: (token: string) => void) => void;
}): AuthenticatorPort {
  const staticAuth = createStaticCredentialAuthenticator({
    credentials: {
      [options.readerToken]: {
        subject: 'usr-reader',
        roles: [...rolesForRole('reader')],
        claims: { role: 'reader' },
      },
      [options.writerToken]: {
        subject: 'usr-writer',
        roles: [...rolesForRole('writer')],
        claims: { role: 'writer' },
      },
      [options.adminToken]: {
        subject: 'usr-admin',
        roles: [...rolesForRole('admin')],
        claims: { role: 'admin' },
      },
    },
  });

  const jwtAuth: AuthenticatorPort = {
    async authenticate(request: AuthnRequest): Promise<AuthnResult> {
      const token = extractRequestToken(request);
      if (!token) {
        return { ok: false, reason: 'auth.missing-bearer-token' };
      }
      const verified = await verifyHs256Jwt(options.hmacKey, token);
      if (!verified) {
        return { ok: false, reason: 'auth.invalid-jwt' };
      }
      return {
        ok: true,
        principal: {
          subject: verified.sub,
          scheme: 'bearer',
          scopes: [],
          roles: [...rolesForRole(verified.role)],
          claims: { role: verified.role },
        },
      };
    },
  };

  const composite = createCompositeAuthenticator([staticAuth, jwtAuth]);

  const innerAuth: AuthenticatorPort = {
    async authenticate(request: AuthnRequest): Promise<AuthnResult> {
      const token = extractRequestToken(request);
      if (!token) {
        return { ok: false, reason: 'auth.missing-token' };
      }
      if (options.revokedTokens.has(token)) {
        return { ok: false, reason: 'auth.token-revoked' };
      }
      // If Authorization was absent on /protected/stream, synthesize header lookup for staticAuth.
      const forwardedReq: AuthnRequest = request.header('authorization') ? request : {
        ...request,
        header(name: string) {
          if (name.toLowerCase() === 'authorization') return `Bearer ${token}`;
          return request.header(name);
        },
      };
      const result = await composite.authenticate(forwardedReq);
      if (!result.ok) {
        return result;
      }
      return {
        ok: true,
        principal: {
          ...result.principal,
          claims: {
            ...(result.principal.claims ?? {}),
            rawToken: token,
          },
        },
      };
    },
  };

  if (options.enableCache) {
    const cached = createCachedAuthenticator(innerAuth, {
      ttlMs: 60_000,
      maxEntries: 4096,
      extractCredential: (request) => {
        const token = extractRequestToken(request);
        return token ? { scheme: 'bearer', token } : undefined;
      },
    });
    options.onRevokerReady?.((token) => {
      cached.revokeToken(token, 'bearer');
    });
    return cached;
  }

  return innerAuth;
}

export function createS8Authorizer(): MatchAwareAuthorizerPort {
  return createScopeAuthorizer({
    denyByDefault: true,
    rules: [
      {
        match: (request) => request.path === '/protected/admin',
        requireRoles: ['admin'],
      },
      {
        match: (request) => request.path === '/protected/publish',
        requireRoles: ['writer'],
      },
      {
        match: (request) => request.path.startsWith('/protected'),
        requireRoles: ['reader'],
      },
    ],
  });
}
