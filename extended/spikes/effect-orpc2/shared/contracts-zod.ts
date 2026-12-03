import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { z } from 'zod';
import { accessMeta, rateLimitMeta } from './orpc-meta.ts';

// ---------------------------------------------------------------------------
// S8 Auth & Security Seams Contract (Zod v4 + oRPC v2)
// ---------------------------------------------------------------------------

export const UpOutputSchema: z.ZodObject<{ ok: z.ZodBoolean }> = z.object({
  ok: z.boolean(),
});

export const AuthIssueInputSchema: z.ZodObject<{
  sub: z.ZodString;
  role: z.ZodEnum<{ reader: 'reader'; writer: 'writer'; admin: 'admin' }>;
}> = z.object({
  sub: z.string().min(1),
  role: z.enum(['reader', 'writer', 'admin']),
});

export const AuthIssueOutputSchema: z.ZodObject<{
  token: z.ZodString;
  sub: z.ZodString;
  role: z.ZodString;
}> = z.object({
  token: z.string(),
  sub: z.string(),
  role: z.string(),
});

export const AuthRevokeInputSchema: z.ZodObject<{
  token: z.ZodString;
}> = z.object({
  token: z.string().min(1),
});

export const AuthRevokeOutputSchema: z.ZodObject<{
  revoked: z.ZodBoolean;
}> = z.object({
  revoked: z.boolean(),
});

export const ProtectedChirpsOutputSchema: z.ZodObject<{
  principal: z.ZodString;
  role: z.ZodString;
  items: z.ZodArray<z.ZodObject<{ id: z.ZodNumber; text: z.ZodString }>>;
}> = z.object({
  principal: z.string(),
  role: z.string(),
  items: z.array(z.object({ id: z.number().int(), text: z.string() })),
});

export const ProtectedAdminOutputSchema: z.ZodObject<{
  principal: z.ZodString;
  role: z.ZodString;
  ok: z.ZodBoolean;
}> = z.object({
  principal: z.string(),
  role: z.string(),
  ok: z.boolean(),
});

export const ProtectedPublishInputSchema: z.ZodObject<{
  text: z.ZodString;
}> = z.object({
  text: z.string().min(1),
});

export const ProtectedPublishOutputSchema: z.ZodObject<{
  ok: z.ZodBoolean;
  seq: z.ZodNumber;
}> = z.object({
  ok: z.boolean(),
  seq: z.number().int(),
});

export const S8StatsOutputSchema: z.ZodObject<{
  authorizedRequests: z.ZodNumber;
  rejected401: z.ZodNumber;
  rejected403: z.ZodNumber;
  activeStreams: z.ZodNumber;
  revokedCount: z.ZodNumber;
}> = z.object({
  authorizedRequests: z.number().int(),
  rejected401: z.number().int(),
  rejected403: z.number().int(),
  activeStreams: z.number().int(),
  revokedCount: z.number().int(),
});

export const S8Contract = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(UpOutputSchema),
  publicPing: oc
    .meta(openapi({ method: 'GET', path: '/public/ping' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(UpOutputSchema),
  authIssue: oc
    .meta(openapi({ method: 'POST', path: '/auth/issue' }))
    .meta(accessMeta({ authentication: 'none' }))
    .input(AuthIssueInputSchema)
    .output(AuthIssueOutputSchema),
  authRevoke: oc
    .meta(openapi({ method: 'POST', path: '/auth/revoke' }))
    .meta(accessMeta({ authentication: 'none' }))
    .input(AuthRevokeInputSchema)
    .output(AuthRevokeOutputSchema),
  protectedChirps: oc
    .meta(openapi({ method: 'GET', path: '/protected/chirps' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(ProtectedChirpsOutputSchema),
  protectedAdmin: oc
    .meta(openapi({ method: 'GET', path: '/protected/admin' }))
    .meta(accessMeta({ authentication: 'required', roles: ['admin'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(ProtectedAdminOutputSchema),
  protectedPublish: oc
    .meta(openapi({ method: 'POST', path: '/protected/publish' }))
    .meta(accessMeta({ authentication: 'required', roles: ['writer', 'admin'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .input(ProtectedPublishInputSchema)
    .output(ProtectedPublishOutputSchema),
  protectedStream: oc
    .meta(openapi({ method: 'GET', path: '/protected/stream', outputStructure: 'detailed' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'], allowQueryToken: true }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(z.any()),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(S8StatsOutputSchema),
} as const;

// ---------------------------------------------------------------------------
// S10 / S11 Validation & OTLP Contract
// ---------------------------------------------------------------------------

export const EchoAuthorSchema = z.object({
  id: z.number().int().min(1),
  username: z.string().min(1),
  verified: z.boolean(),
});

export const EchoItemSchema = z.object({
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

export const EchoValidateInputSchema = z.object({
  requestId: z.string().min(1),
  author: EchoAuthorSchema,
  items: z.array(EchoItemSchema).min(1).max(5000),
});

export const EchoValidateOutputSchema = z.object({
  ok: z.literal(true),
  count: z.number().int().min(1),
  checksum: z.number().int().nonnegative(),
  data: EchoValidateInputSchema,
});

export const S10StatsOutputSchema = z.object({
  validatedCount: z.number().int(),
  rejectedCount: z.number().int(),
  otelEnabled: z.boolean(),
});

export const S10Contract = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .output(UpOutputSchema),
  echoValidate: oc
    .meta(openapi({ method: 'POST', path: '/echo/validate' }))
    .input(EchoValidateInputSchema)
    .output(EchoValidateOutputSchema),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .output(S10StatsOutputSchema),
} as const;

// ---------------------------------------------------------------------------
// S2 Internal + BFF Contracts
// ---------------------------------------------------------------------------

export const BffChirpItemSchema = z.object({
  id: z.number().int(),
  text: z.string(),
  authorId: z.number().int(),
});

export const InternalFeedOutputSchema = z.object({
  items: z.array(BffChirpItemSchema),
  traceId: z.string(),
  authorized: z.boolean(),
});

export const AuthorStatsOutputSchema = z.object({
  authorId: z.number().int(),
  username: z.string(),
  chirpCount: z.number().int(),
  followersCount: z.number().int(),
  likesTotal: z.number().int(),
  traceId: z.string(),
  authorized: z.boolean(),
});

export const UnreadNotificationsOutputSchema = z.object({
  authorId: z.number().int(),
  unreadCount: z.number().int(),
  traceId: z.string(),
  authorized: z.boolean(),
});

export const S2InternalContract = {
  feed: oc
    .meta(openapi({ method: 'GET', path: '/internal/feed' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(z.object({ authorId: z.coerce.number().int().min(1).max(10) }))
    .output(InternalFeedOutputSchema),
  authorStats: oc
    .meta(openapi({ method: 'GET', path: '/internal/authors/{id}/stats' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(z.object({ id: z.coerce.number().int().min(1).max(10) }))
    .output(AuthorStatsOutputSchema),
  notificationsUnread: oc
    .meta(openapi({ method: 'GET', path: '/internal/notifications/unread' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(z.object({ authorId: z.coerce.number().int().min(1).max(10) }))
    .output(UnreadNotificationsOutputSchema),
} as const;

export const DashboardHopSchema = z.object({
  service: z.string(),
  traceId: z.string(),
  authorized: z.boolean(),
});

export const DashboardOutputSchema = z.object({
  authorId: z.number().int(),
  mode: z.string(),
  cache: z.string(),
  authorStats: z.object({
    authorId: z.number().int(),
    username: z.string(),
    chirpCount: z.number().int(),
    followersCount: z.number().int(),
    likesTotal: z.number().int(),
  }),
  feed: z.array(BffChirpItemSchema),
  unreadCount: z.number().int(),
  traceparent: z.string(),
  hops: z.array(DashboardHopSchema),
});

export const S2BffContract = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(UpOutputSchema),
  dashboard: oc
    .meta(openapi({ method: 'GET', path: '/bff/dashboard' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(
      z.object({
        authorId: z.coerce.number().int().min(1).max(10),
        bypassCache: z.string().optional(),
      }),
    )
    .output(DashboardOutputSchema),
  invalidate: oc
    .meta(openapi({ method: 'POST', path: '/bff/invalidate' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(z.object({ authorId: z.number().int().min(1).max(10) }))
    .output(z.object({ invalidated: z.boolean(), authorId: z.number().int() })),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(
      z.object({
        mode: z.string(),
        cacheHits: z.number().int(),
        cacheMisses: z.number().int(),
        internalHops: z.number().int(),
      }),
    ),
} as const;
