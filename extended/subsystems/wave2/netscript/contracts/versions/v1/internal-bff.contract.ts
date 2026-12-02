/**
 * Internal 3-service BFF contract for Wave F2 Track S2.
 *
 * Consumed over both `@netscript/sdk/in-process` (`createInProcessServiceClient`)
 * and HTTP loopback (`createServiceClient`) with identical Zod schemas and authn.
 */

import { baseContract } from '@netscript/contracts';
import { z } from 'zod';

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

export const InternalBffContractV1 = {
  feed: baseContract
    .route({ method: 'GET', path: '/feed' })
    .input(z.object({ authorId: z.coerce.number().int().min(1).max(10) }))
    .output(InternalFeedOutputSchema),
  authorStats: baseContract
    .route({ method: 'GET', path: '/authors/{id}/stats' })
    .input(z.object({ id: z.coerce.number().int().min(1).max(10) }))
    .output(AuthorStatsOutputSchema),
  notificationsUnread: baseContract
    .route({ method: 'GET', path: '/notifications/unread' })
    .input(z.object({ authorId: z.coerce.number().int().min(1).max(10) }))
    .output(UnreadNotificationsOutputSchema),
};

export type BffChirpItem = z.infer<typeof BffChirpItemSchema>;
export type InternalFeedOutput = z.infer<typeof InternalFeedOutputSchema>;
export type AuthorStatsOutput = z.infer<typeof AuthorStatsOutputSchema>;
export type UnreadNotificationsOutput = z.infer<typeof UnreadNotificationsOutputSchema>;
