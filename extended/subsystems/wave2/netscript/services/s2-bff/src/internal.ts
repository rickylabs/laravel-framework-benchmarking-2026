import { implement } from '@orpc/server';
import { InternalBffContractV1 } from '@wave2-chirper/contracts';
import { createService } from '@netscript/service';
import { createStaticCredentialAuthenticator, type Principal } from '@netscript/service/auth';

export interface InternalServiceContext {
  readonly traceId: string;
  readonly principal?: Principal;
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function randomHex(bytesLen: number): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function resolveTraceContext(incomingHeader: string | undefined): {
  readonly traceparent: string;
  readonly traceId: string;
} {
  if (incomingHeader) {
    const match = TRACEPARENT_RE.exec(incomingHeader.trim());
    if (match) {
      const traceId = match[2].toLowerCase();
      return { traceparent: incomingHeader.trim(), traceId };
    }
  }
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return {
    traceparent: `00-${traceId}-${spanId}-01`,
    traceId,
  };
}

export function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function createStaticTokenCredentials(tokens: {
  readonly reader: string;
  readonly writer: string;
  readonly admin: string;
}) {
  return {
    [tokens.reader]: { subject: 'usr-reader', roles: ['reader'] },
    [tokens.writer]: { subject: 'usr-writer', roles: ['writer', 'reader'] },
    [tokens.admin]: { subject: 'usr-admin', roles: ['admin', 'writer', 'reader'] },
  };
}

export function buildInternalRouter() {
  const impl = implement({
    v1: {
      internal: InternalBffContractV1,
    },
  }).$context<InternalServiceContext>();

  return impl.router({
    v1: {
      internal: {
        feed: impl.v1.internal.feed.handler(({ input, context }) => {
          const items = Array.from({ length: 20 }, (_, idx) => {
            const id = (input.authorId - 1) * 20 + idx + 1;
            return {
              id,
              text: `Chirp ${id} by author${input.authorId}`,
              authorId: input.authorId,
            };
          });
          return {
            items,
            traceId: context.traceId,
            authorized: Boolean(context.principal),
          };
        }),
        authorStats: impl.v1.internal.authorStats.handler(({ input, context }) => ({
          authorId: input.id,
          username: `author${input.id}`,
          chirpCount: 20,
          followersCount: 100 + input.id * 20,
          likesTotal: 500 + input.id * 40,
          traceId: context.traceId,
          authorized: Boolean(context.principal),
        })),
        notificationsUnread: impl.v1.internal.notificationsUnread.handler(({ input, context }) => ({
          authorId: input.authorId,
          unreadCount: (input.authorId % 5) + 3,
          traceId: context.traceId,
          authorized: Boolean(context.principal),
        })),
      },
    },
  });
}

export function createInternalBffService(tokens: {
  readonly reader: string;
  readonly writer: string;
  readonly admin: string;
}) {
  const router = buildInternalRouter();
  const authenticator = createStaticCredentialAuthenticator({
    credentials: createStaticTokenCredentials(tokens),
  });

  return createService(router, {
    name: 's2-internal',
    version: '1.0.0',
  })
    .use(async (c, next) => {
      await next();
      if (c.res.status === 401) {
        c.res = Response.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 });
      }
    })
    .withContext((c) => {
      const { traceId } = resolveTraceContext(c.req.header('traceparent'));
      return {
        traceId,
        principal: c.get('principal'),
      };
    })
    .withAuthn({
      authenticator,
      protect: ['/internal', '/api'],
      allowAnonymous: ['/health', '/up'],
    })
    .withRPC({ apiPath: '/internal', rpcPath: '/api/rpc' });
}
