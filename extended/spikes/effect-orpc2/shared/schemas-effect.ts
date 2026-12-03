import { Schema } from 'effect';

// ---------------------------------------------------------------------------
// S8 Auth & Security Schemas (Pure Effect.Schema, zero @orpc/* deps)
// ---------------------------------------------------------------------------

export const EffectUpOutputSchema = Schema.Struct({
  ok: Schema.Boolean,
});

export const EffectRoleSchema = Schema.Literals(['reader', 'writer', 'admin']);

export const EffectAuthIssueInputSchema = Schema.Struct({
  sub: Schema.String.check(Schema.isMinLength(1)),
  role: EffectRoleSchema,
});

export const EffectAuthIssueOutputSchema = Schema.Struct({
  token: Schema.String,
  sub: Schema.String,
  role: Schema.String,
});

export const EffectAuthRevokeInputSchema = Schema.Struct({
  token: Schema.String.check(Schema.isMinLength(1)),
});

export const EffectAuthRevokeOutputSchema = Schema.Struct({
  revoked: Schema.Boolean,
});

export const EffectProtectedChirpsOutputSchema = Schema.Struct({
  principal: Schema.String,
  role: Schema.String,
  items: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      text: Schema.String,
    }),
  ),
});

export const EffectProtectedAdminOutputSchema = Schema.Struct({
  principal: Schema.String,
  role: Schema.String,
  ok: Schema.Boolean,
});

export const EffectProtectedPublishInputSchema = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1)),
});

export const EffectProtectedPublishOutputSchema = Schema.Struct({
  ok: Schema.Boolean,
  seq: Schema.Int,
});

export const EffectS8StatsOutputSchema = Schema.Struct({
  authorizedRequests: Schema.Int,
  rejected401: Schema.Int,
  rejected403: Schema.Int,
  activeStreams: Schema.Int,
  revokedCount: Schema.Int,
});

// ---------------------------------------------------------------------------
// S10 / S11 Validation Schemas
// ---------------------------------------------------------------------------

export const EffectEchoAuthorSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  username: Schema.String.check(Schema.isMinLength(1)),
  verified: Schema.Boolean,
});

export const EffectEchoItemSchema = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
  tags: Schema.Array(Schema.String),
  metrics: Schema.Struct({
    likes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    reposts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  nested: Schema.Struct({
    region: Schema.Literals(['us', 'eu', 'apac']),
    flags: Schema.Array(Schema.Boolean),
  }),
});

export const EffectEchoValidateInputSchema = Schema.Struct({
  requestId: Schema.String.check(Schema.isMinLength(1)),
  author: EffectEchoAuthorSchema,
  items: Schema.Array(EffectEchoItemSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5000),
  ),
});

export const EffectEchoValidateOutputSchema = Schema.Struct({
  ok: Schema.Literal(true),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  checksum: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  data: EffectEchoValidateInputSchema,
});

export const EffectS10StatsOutputSchema = Schema.Struct({
  validatedCount: Schema.Int,
  rejectedCount: Schema.Int,
  otelEnabled: Schema.Boolean,
});

// ---------------------------------------------------------------------------
// S2 Internal + BFF Schemas
// ---------------------------------------------------------------------------

export const AuthorIdIntSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(10),
);

export const AuthorIdQueryOrIntSchema = Schema.Union([
  AuthorIdIntSchema,
  Schema.FiniteFromString.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(10),
  ),
]);

export const EffectBffChirpItemSchema = Schema.Struct({
  id: Schema.Int,
  text: Schema.String,
  authorId: Schema.Int,
});

export const EffectInternalFeedOutputSchema = Schema.Struct({
  items: Schema.Array(EffectBffChirpItemSchema),
  traceId: Schema.String,
  authorized: Schema.Boolean,
});

export const EffectAuthorStatsOutputSchema = Schema.Struct({
  authorId: Schema.Int,
  username: Schema.String,
  chirpCount: Schema.Int,
  followersCount: Schema.Int,
  likesTotal: Schema.Int,
  traceId: Schema.String,
  authorized: Schema.Boolean,
});

export const EffectUnreadNotificationsOutputSchema = Schema.Struct({
  authorId: Schema.Int,
  unreadCount: Schema.Int,
  traceId: Schema.String,
  authorized: Schema.Boolean,
});

export const EffectDashboardHopSchema = Schema.Struct({
  service: Schema.String,
  traceId: Schema.String,
  authorized: Schema.Boolean,
});

export const EffectDashboardOutputSchema = Schema.Struct({
  authorId: Schema.Int,
  mode: Schema.String,
  cache: Schema.String,
  authorStats: Schema.Struct({
    authorId: Schema.Int,
    username: Schema.String,
    chirpCount: Schema.Int,
    followersCount: Schema.Int,
    likesTotal: Schema.Int,
  }),
  feed: Schema.Array(EffectBffChirpItemSchema),
  unreadCount: Schema.Int,
  traceparent: Schema.String,
  hops: Schema.Array(EffectDashboardHopSchema),
});
