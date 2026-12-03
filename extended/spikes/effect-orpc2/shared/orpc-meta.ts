import { defineMeta } from '@orpc/contract';
import type { AccessPolicyMeta, RateLimitMeta } from './auth-core.ts';

const accessMetaTuple = defineMeta<'access', AccessPolicyMeta>(
  'access',
  (incoming, current) => ({ ...current, ...incoming }),
);

export const accessMeta: typeof accessMetaTuple[0] = accessMetaTuple[0];
export const getAccessMeta: typeof accessMetaTuple[1] = accessMetaTuple[1];

const rateLimitMetaTuple = defineMeta<'rateLimit', RateLimitMeta>(
  'rateLimit',
  (incoming, current) => ({ ...current, ...incoming }),
);

export const rateLimitMeta: typeof rateLimitMetaTuple[0] = rateLimitMetaTuple[0];
export const getRateLimitMeta: typeof rateLimitMetaTuple[1] = rateLimitMetaTuple[1];
