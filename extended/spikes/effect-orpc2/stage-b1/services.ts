import { Effect } from 'effect';
import { ORPCError } from '@orpc/client';
import type { EffectWrapOptions } from '@orpc/effect';
import {
  AuthService,
  type AuthServiceApi,
  CurrentPrincipal,
  ForbiddenError,
  RateLimitedError,
  RateLimitService,
  type RateLimitServiceApi,
  UnauthenticatedError,
  type AuthDomainError,
} from '../shared/effect-services.ts';

export {
  AuthService,
  type AuthServiceApi,
  CurrentPrincipal,
  ForbiddenError,
  RateLimitedError,
  RateLimitService,
  type RateLimitServiceApi,
  UnauthenticatedError,
  type AuthDomainError,
};

/**
 * Idempotent `'effect/wrap'` error bridge mapping Effect tagged domain errors
 * to oRPC `ORPCError` instances while preserving existing `ORPCError` values.
 */
export function bridgeDomainErrorToORPC<A>(
  effect: Effect.Effect<A, unknown>,
  opts: EffectWrapOptions,
): Effect.Effect<A, unknown> {
  return effect.pipe(
    Effect.mapError((err) => {
      if (err instanceof ORPCError) return err;
      if (err instanceof UnauthenticatedError) {
        return new ORPCError('UNAUTHORIZED', { message: err.reason });
      }
      if (err instanceof ForbiddenError) {
        return new ORPCError('FORBIDDEN', { message: err.reason });
      }
      if (err instanceof RateLimitedError) {
        const resHeaders = (opts.context as { readonly resHeaders?: Headers })?.resHeaders;
        resHeaders?.set('Retry-After', String(err.retryAfter));
        return new ORPCError('TOO_MANY_REQUESTS', {
          message: 'Too many requests',
          data: { retryAfter: err.retryAfter, limit: err.limit },
        });
      }
      return err;
    }),
  );
}
