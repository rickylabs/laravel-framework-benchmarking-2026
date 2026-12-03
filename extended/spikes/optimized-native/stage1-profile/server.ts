import inspector from 'node:inspector';
import { AsyncLocalStorage } from 'node:async_hooks';
import { configureLogging } from '@netscript/logger';
import { baseContract } from '@netscript/contracts';
import { createService } from '@netscript/service';
import {
  type AuthenticatorPort,
  type AuthnRequest,
  type AuthnResult,
  createCompositeAuthenticator,
  createContractAuthorizer,
  createScopeAuthorizer,
  createStaticCredentialAuthenticator,
  type Principal,
} from '@netscript/service/auth';
import { implement } from '@orpc/server';
import { z } from 'zod';

// Exact Echo schemas matching wave3/netscript/contracts/versions/v1/echo.contract.ts
const EchoAuthorSchema = z.object({
  id: z.number().int().min(1),
  username: z.string().min(1),
  verified: z.boolean(),
});

const EchoItemSchema = z.object({
  id: z.number().int().min(1),
  text: z.string().min(1).max(1000),
  tags: z.array(z.string()),
  metrics: z.object({
    likes: z.number().int().min(0),
    reposts: z.number().int().min(0),
  }),
  nested: z.object({
    region: z.enum(['us', 'eu', 'apac']),
    flags: z.array(z.boolean()),
  }),
});

const EchoValidateInputSchema = z.object({
  requestId: z.string().min(1),
  author: EchoAuthorSchema,
  items: z.array(EchoItemSchema).min(1).max(5000),
});

const EchoValidateOutputSchema = z.object({
  ok: z.literal(true),
  count: z.number().int().min(1),
  checksum: z.number().int().nonnegative(),
  data: EchoValidateInputSchema,
});

const ProfileContract = {
  v1: {
    echo: {
      validate: baseContract
        .route({ method: 'POST', path: '/echo/validate' })
        .meta({ access: { authentication: 'none' } })
        .input(EchoValidateInputSchema)
        .output(EchoValidateOutputSchema),
    },
    protected: {
      chirps: baseContract
        .route({ method: 'GET', path: '/chirps' })
        .meta({ access: { authentication: 'required', roles: ['reader'] } })
        .output(z.object({
          principal: z.string(),
          role: z.string(),
          items: z.array(z.object({ id: z.number(), text: z.string() })),
        })),
    },
  },
};

const streamQueryTokenStorage = new AsyncLocalStorage<string | undefined>();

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

async function importHs256Key(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

async function signHs256Jwt(key: CryptoKey, sub: string, role: string): Promise<string> {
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
): Promise<{ readonly sub: string; readonly role: 'reader' | 'writer' | 'admin' } | null> {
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

function extractRequestToken(req: Pick<AuthnRequest, 'header'>): string | null {
  const auth = req.header('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
    return null;
  }
  const queryToken = streamQueryTokenStorage.getStore();
  return queryToken && queryToken.length > 0 ? queryToken : null;
}

await configureLogging({ level: 'warning', format: 'text' });

const mode = (Deno.env.get('PROFILE_MODE') ?? 's8').toLowerCase();
const port = Number.parseInt(Deno.env.get('PORT') ?? '8000', 10);
const hmacKey = await importHs256Key('wave2-s8-benchmark-secret');
const revokedTokens = new Set<string>();

const session = new inspector.Session();
session.connect();
const post = <T = unknown>(method: string, params?: Record<string, unknown>) =>
  new Promise<T>((resolve, reject) => {
    session.post(method, params ?? {}, (err, res) => (err ? reject(err) : resolve(res as T)));
  });

await post('Profiler.enable');
await post('Profiler.setSamplingInterval', { interval: 100 });
let profiling = false;

if (mode === 's8') {
  const staticAuth = createStaticCredentialAuthenticator({
    credentials: {
      'tok-reader': { subject: 'usr-reader', roles: ['reader'], claims: { role: 'reader' } },
      'tok-writer': { subject: 'usr-writer', roles: ['writer', 'reader'], claims: { role: 'writer' } },
      'tok-admin': { subject: 'usr-admin', roles: ['admin', 'writer', 'reader'], claims: { role: 'admin' } },
    },
  });
  const jwtAuth: AuthenticatorPort = {
    async authenticate(request: AuthnRequest): Promise<AuthnResult> {
      const token = extractRequestToken(request);
      if (!token) return { ok: false, reason: 'auth.missing-bearer-token' };
      const verified = await verifyHs256Jwt(hmacKey, token);
      if (!verified) return { ok: false, reason: 'auth.invalid-jwt' };
      return {
        ok: true,
        principal: {
          subject: verified.sub,
          scheme: 'bearer',
          scopes: [],
          roles: [verified.role],
          claims: { role: verified.role },
        },
      };
    },
  };
  const composite = createCompositeAuthenticator([staticAuth, jwtAuth]);
  const authenticator: AuthenticatorPort = {
    async authenticate(request: AuthnRequest): Promise<AuthnResult> {
      const token = extractRequestToken(request);
      if (!token) return { ok: false, reason: 'auth.missing-token' };
      if (revokedTokens.has(token)) return { ok: false, reason: 'auth.token-revoked' };
      const result = await composite.authenticate(request);
      if (!result.ok) return result;
      return {
        ok: true,
        principal: {
          ...result.principal,
          claims: { ...(result.principal.claims ?? {}), rawToken: token },
        },
      };
    },
  };
  const authorizer = createScopeAuthorizer({
    denyByDefault: true,
    rules: [
      { match: (req) => req.path === '/protected/admin', requireRoles: ['admin'] },
      { match: (req) => req.path.startsWith('/protected'), requireRoles: ['reader'] },
    ],
  });

  const app = createService({}, { name: 's8-auth', version: '1.0.0' })
    .use(async (c, next) => {
      const path = c.req.path;
      const queryToken = path === '/protected/stream' ? c.req.query('token') : undefined;
      await streamQueryTokenStorage.run(queryToken, async () => {
        await next();
      });
      if (c.res.status === 401) {
        c.res = Response.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 });
      } else if (c.res.status === 403) {
        c.res = Response.json({ code: 'FORBIDDEN', message: 'Forbidden' }, { status: 403 });
      }
    })
    .withHealth()
    .withAuthn({
      authenticator,
      protect: ['/protected'],
      allowAnonymous: ['/up', '/public', '/auth', '/health', '/__profile'],
    })
    .withAuthz({ authorizer })
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('get', '/public/ping', (c) => c.json({ ok: true }, 200))
    .route('post', '/auth/issue', async (c) => {
      const b = await c.req.json() as { sub: string; role: string };
      const token = await signHs256Jwt(hmacKey, b.sub, b.role);
      return c.json({ token }, 200);
    })
    .route('get', '/protected/chirps', (c) => {
      const principal = c.get('principal') as Principal;
      const role = String(principal.claims?.role ?? principal.roles[0] ?? 'reader');
      return c.json({
        principal: principal.subject,
        role,
        items: [{ id: 1, text: 'Chirp 1' }],
      }, 200);
    })
    .route('post', '/__profile/start', async (c) => {
      if (!profiling) {
        await post('Profiler.start');
        profiling = true;
      }
      return c.json({ started: true }, 200);
    })
    .route('post', '/__profile/stop', async (c) => {
      if (!profiling) return c.json({ error: 'not profiling' }, 400);
      const res = await post<{ profile: unknown }>('Profiler.stop');
      profiling = false;
      return c.json(res.profile, 200);
    });

  await app.serve({ port, hostname: '0.0.0.0' });
} else {
  // S10 custom route + wireRpc oRPC OpenAPI route
  const impl = implement(ProfileContract.v1);
  const router = {
    v1: {
      echo: {
        validate: impl.echo.validate.handler(({ input }) => {
          let checksum = 0;
          for (let i = 0; i < input.items.length; i += 1) {
            const item = input.items[i];
            checksum += item.id + item.metrics.likes;
          }
          return {
            ok: true as const,
            count: input.items.length,
            checksum,
            data: input,
          };
        }),
      },
      protected: {
        chirps: impl.protected.chirps.handler(({ context }) => {
          const p = (context as { principal?: Principal }).principal;
          return {
            principal: p?.subject ?? 'usr-reader',
            role: 'reader',
            items: [{ id: 1, text: 'Chirp 1' }],
          };
        }),
      },
    },
  };

  const staticAuth = createStaticCredentialAuthenticator({
    credentials: {
      'tok-reader': { subject: 'usr-reader', roles: ['reader'], claims: { role: 'reader' } },
    },
  });
  const contractAuthorizer = createContractAuthorizer(ProfileContract, {});

  const app = createService(router, { name: 's10-wirerpc', version: '1.0.0' })
    .withHealth()
    .withAuthn({
      authenticator: staticAuth,
      allowAnonymous: ['/up', '/echo', '/health', '/__profile'],
    })
    .withAuthz({ authorizer: contractAuthorizer })
    .withRPC({ apiPath: '/api/v1', rpcPath: '/api/rpc', traceContext: true })
    .route('get', '/up', (c) => c.json({ ok: true }, 200))
    .route('post', '/echo/validate', async (c) => {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid JSON' }, 400);
      }
      const parsed = EchoValidateInputSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json({ code: 'VALIDATION_ERROR', message: 'Invalid' }, 400);
      }
      const data = parsed.data;
      let checksum = 0;
      for (let i = 0; i < data.items.length; i += 1) {
        const item = data.items[i];
        checksum += item.id + item.metrics.likes;
      }
      return c.json({ ok: true, count: data.items.length, checksum, data }, 200);
    })
    .route('post', '/__profile/start', async (c) => {
      if (!profiling) {
        await post('Profiler.start');
        profiling = true;
      }
      return c.json({ started: true }, 200);
    })
    .route('post', '/__profile/stop', async (c) => {
      if (!profiling) return c.json({ error: 'not profiling' }, 400);
      const res = await post<{ profile: unknown }>('Profiler.stop');
      profiling = false;
      return c.json(res.profile, 200);
    });

  await app.serve({ port, hostname: '0.0.0.0' });
}
