import '@orpc/effect/extensions/schema';
import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { Schema } from 'effect';
import { accessMeta, rateLimitMeta } from '../shared/orpc-meta.ts';
import {
  AuthorIdIntSchema,
  AuthorIdQueryOrIntSchema,
  EffectAuthIssueInputSchema,
  EffectAuthIssueOutputSchema,
  EffectAuthRevokeInputSchema,
  EffectAuthRevokeOutputSchema,
  EffectAuthorStatsOutputSchema,
  EffectDashboardHopSchema,
  EffectDashboardOutputSchema,
  EffectEchoAuthorSchema,
  EffectEchoItemSchema,
  EffectEchoValidateInputSchema,
  EffectEchoValidateOutputSchema,
  EffectInternalFeedOutputSchema,
  EffectProtectedAdminOutputSchema,
  EffectProtectedChirpsOutputSchema,
  EffectProtectedPublishInputSchema,
  EffectProtectedPublishOutputSchema,
  EffectRoleSchema,
  EffectS10StatsOutputSchema,
  EffectS8StatsOutputSchema,
  EffectUnreadNotificationsOutputSchema,
  EffectUpOutputSchema,
  EffectBffChirpItemSchema,
} from '../shared/schemas-effect.ts';

export {
  AuthorIdIntSchema,
  AuthorIdQueryOrIntSchema,
  EffectAuthIssueInputSchema,
  EffectAuthIssueOutputSchema,
  EffectAuthRevokeInputSchema,
  EffectAuthRevokeOutputSchema,
  EffectAuthorStatsOutputSchema,
  EffectBffChirpItemSchema,
  EffectDashboardHopSchema,
  EffectDashboardOutputSchema,
  EffectEchoAuthorSchema,
  EffectEchoItemSchema,
  EffectEchoValidateInputSchema,
  EffectEchoValidateOutputSchema,
  EffectInternalFeedOutputSchema,
  EffectProtectedAdminOutputSchema,
  EffectProtectedChirpsOutputSchema,
  EffectProtectedPublishInputSchema,
  EffectProtectedPublishOutputSchema,
  EffectRoleSchema,
  EffectS10StatsOutputSchema,
  EffectS8StatsOutputSchema,
  EffectUnreadNotificationsOutputSchema,
  EffectUpOutputSchema,
};

export const S8ContractEffect = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(EffectUpOutputSchema),
  publicPing: oc
    .meta(openapi({ method: 'GET', path: '/public/ping' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(EffectUpOutputSchema),
  authIssue: oc
    .meta(openapi({ method: 'POST', path: '/auth/issue' }))
    .meta(accessMeta({ authentication: 'none' }))
    .input(EffectAuthIssueInputSchema)
    .output(EffectAuthIssueOutputSchema),
  authRevoke: oc
    .meta(openapi({ method: 'POST', path: '/auth/revoke' }))
    .meta(accessMeta({ authentication: 'none' }))
    .input(EffectAuthRevokeInputSchema)
    .output(EffectAuthRevokeOutputSchema),
  protectedChirps: oc
    .meta(openapi({ method: 'GET', path: '/protected/chirps' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(EffectProtectedChirpsOutputSchema),
  protectedAdmin: oc
    .meta(openapi({ method: 'GET', path: '/protected/admin' }))
    .meta(accessMeta({ authentication: 'required', roles: ['admin'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(EffectProtectedAdminOutputSchema),
  protectedPublish: oc
    .meta(openapi({ method: 'POST', path: '/protected/publish' }))
    .meta(accessMeta({ authentication: 'required', roles: ['writer', 'admin'] }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .input(EffectProtectedPublishInputSchema)
    .output(EffectProtectedPublishOutputSchema),
  protectedStream: oc
    .meta(openapi({ method: 'GET', path: '/protected/stream', outputStructure: 'detailed' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'], allowQueryToken: true }))
    .meta(rateLimitMeta({ limit: 1_000_000, windowMs: 60_000 }))
    .output(Schema.Any),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(EffectS8StatsOutputSchema),
} as const;

export const S10ContractEffect = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .output(EffectUpOutputSchema),
  echoValidate: oc
    .meta(openapi({ method: 'POST', path: '/echo/validate' }))
    .input(EffectEchoValidateInputSchema)
    .output(EffectEchoValidateOutputSchema),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .output(EffectS10StatsOutputSchema),
} as const;

export const S2InternalContractEffect = {
  feed: oc
    .meta(openapi({ method: 'GET', path: '/internal/feed' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(Schema.Struct({ authorId: AuthorIdQueryOrIntSchema }))
    .output(EffectInternalFeedOutputSchema),
  authorStats: oc
    .meta(openapi({ method: 'GET', path: '/internal/authors/{id}/stats' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(Schema.Struct({ id: AuthorIdQueryOrIntSchema }))
    .output(EffectAuthorStatsOutputSchema),
  notificationsUnread: oc
    .meta(openapi({ method: 'GET', path: '/internal/notifications/unread' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(Schema.Struct({ authorId: AuthorIdQueryOrIntSchema }))
    .output(EffectUnreadNotificationsOutputSchema),
} as const;

export const S2BffContractEffect = {
  up: oc
    .meta(openapi({ method: 'GET', path: '/up' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(EffectUpOutputSchema),
  dashboard: oc
    .meta(openapi({ method: 'GET', path: '/bff/dashboard' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(
      Schema.Struct({
        authorId: AuthorIdQueryOrIntSchema,
        bypassCache: Schema.optional(Schema.String),
      }),
    )
    .output(EffectDashboardOutputSchema),
  invalidate: oc
    .meta(openapi({ method: 'POST', path: '/bff/invalidate' }))
    .meta(accessMeta({ authentication: 'required', roles: ['reader'] }))
    .input(Schema.Struct({ authorId: AuthorIdIntSchema }))
    .output(Schema.Struct({ invalidated: Schema.Boolean, authorId: Schema.Int })),
  stats: oc
    .meta(openapi({ method: 'GET', path: '/stats' }))
    .meta(accessMeta({ authentication: 'none' }))
    .output(
      Schema.Struct({
        mode: Schema.String,
        cacheHits: Schema.Int,
        cacheMisses: Schema.Int,
        internalHops: Schema.Int,
      }),
    ),
} as const;
