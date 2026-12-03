import { Context, Data, Effect, Layer } from 'effect';
import {
  BenchAuthEngine,
  type BenchPrincipal,
  type BenchRole,
  GcraRateLimiter,
  importHs256Key,
  signHs256Jwt,
  type S8StatsSnapshot,
} from './auth-core.ts';

export class UnauthenticatedError extends Data.TaggedError('UnauthenticatedError')<{
  readonly reason: string;
}> {}

export class ForbiddenError extends Data.TaggedError('ForbiddenError')<{
  readonly reason: string;
}> {}

export class RateLimitedError extends Data.TaggedError('RateLimitedError')<{
  readonly retryAfter: number;
  readonly limit: number;
}> {}

export type AuthDomainError = UnauthenticatedError | ForbiddenError | RateLimitedError;

export class CurrentPrincipal extends Context.Service<
  CurrentPrincipal,
  BenchPrincipal
>()('spike/CurrentPrincipal') {}

export interface AuthServiceApi {
  readonly engine: BenchAuthEngine;
  readonly authenticateToken: (
    token: string | null,
  ) => Effect.Effect<BenchPrincipal, UnauthenticatedError>;
  readonly authorizeRoles: (
    principal: BenchPrincipal,
    roles: readonly BenchRole[],
  ) => Effect.Effect<void, ForbiddenError>;
  readonly signToken: (sub: string, role: BenchRole) => Effect.Effect<string>;
  readonly revoke: (token: string) => Effect.Effect<void>;
  readonly publish: (text: string) => Effect.Effect<number>;
  readonly createSseStream: (
    rawToken: string,
    signal?: AbortSignal,
  ) => ReadableStream<Uint8Array>;
  readonly recordAuthorized: () => void;
  readonly stats: () => S8StatsSnapshot;
}

export class AuthService extends Context.Service<
  AuthService,
  AuthServiceApi
>()('spike/AuthService') {
  static readonly layer = (options?: {
    readonly readerToken?: string;
    readonly writerToken?: string;
    readonly adminToken?: string;
    readonly authSecret?: string;
  }): Layer.Layer<AuthService> =>
    Layer.effect(
      AuthService,
      Effect.gen(function* () {
        const readerToken = options?.readerToken ?? Deno.env.get('READER_TOKEN') ?? 'tok-reader';
        const writerToken = options?.writerToken ?? Deno.env.get('WRITER_TOKEN') ?? 'tok-writer';
        const adminToken = options?.adminToken ?? Deno.env.get('ADMIN_TOKEN') ?? 'tok-admin';
        const authSecret = options?.authSecret ?? Deno.env.get('AUTH_SECRET') ??
          'wave2-s8-benchmark-secret';

        const hmacKey = yield* Effect.promise(() => importHs256Key(authSecret));
        const engine = new BenchAuthEngine({
          hmacKey,
          readerToken,
          writerToken,
          adminToken,
        });

        return AuthService.of({
          engine,
          authenticateToken: (token) =>
            Effect.gen(function* () {
              const res = yield* Effect.promise(() => engine.authenticateToken(token));
              if (!res.ok) {
                engine.rejected401 += 1;
                return yield* new UnauthenticatedError({ reason: res.reason });
              }
              return res.principal;
            }),
          authorizeRoles: (principal, roles) =>
            Effect.sync(() => {
              if (roles.length > 0 && !engine.hasAnyRole(principal, roles)) {
                engine.rejected403 += 1;
                return false;
              }
              return true;
            }).pipe(
              Effect.flatMap((ok) =>
                ok ? Effect.void : Effect.fail(new ForbiddenError({ reason: 'authz.forbidden' }))
              ),
            ),
          signToken: (sub, role) => Effect.promise(() => signHs256Jwt(hmacKey, sub, role)),
          revoke: (token) => Effect.sync(() => engine.revoke(token)),
          publish: (text) => Effect.sync(() => engine.publish(text)),
          createSseStream: (rawToken, signal) => engine.createSseStream(rawToken, signal),
          recordAuthorized: () => {
            engine.authorizedRequests += 1;
          },
          stats: () => engine.stats(),
        });
      }),
    );
}

export interface RateLimitServiceApi {
  readonly consume: (
    key: string,
    limit: number,
    windowMs: number,
  ) => Effect.Effect<void, RateLimitedError>;
}

export class RateLimitService extends Context.Service<
  RateLimitService,
  RateLimitServiceApi
>()('spike/RateLimitService') {
  static readonly layer: Layer.Layer<RateLimitService> = Layer.sync(RateLimitService, () => {
    const limiter = new GcraRateLimiter();
    return RateLimitService.of({
      consume: (key, limit, windowMs) => {
        const decision = limiter.consume(key, limit, windowMs);
        return decision.allowed
          ? Effect.void
          : Effect.fail(new RateLimitedError({ retryAfter: decision.retryAfterSeconds, limit }));
      },
    });
  });
}
