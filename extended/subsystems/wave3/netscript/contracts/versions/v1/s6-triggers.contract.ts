/**
 * S6Triggers contract — Version 1
 *
 * Shared type surface between the s6-triggers service and any caller.
 * Using `@orpc/contract` here means the server-side handler and any
 * generated client will automatically stay in type-lockstep.
 */

import { z } from 'zod';
import { baseContract } from '@netscript/contracts';
import { implement } from '@orpc/server';

export const S6TriggersHealthSchemaV1 = z.object({
  status: z.enum(['healthy', 'unhealthy', 'degraded']).describe('Service health status'),
  service: z.string().describe('Service name'),
  version: z.string().describe('Service version'),
  timestamp: z.string().datetime().describe('ISO timestamp'),
  uptime: z.number().int().nonnegative().optional().describe('Uptime in seconds'),
});

export const S6TriggersStatusesV1 = [
  'pending',
  'awaiting_payment',
  'paid',
  'shipped',
  'refunded',
  'cancelled',
] as const;
export const S6TriggersStatusSchemaV1 = z.enum(S6TriggersStatusesV1);

export const S6TriggersListItemSchemaV1 = z.object({
  id: z.number().int().positive().describe('Stable identifier'),
  name: z.string().min(1).describe('Display name'),
  reference: z.string().min(1).describe('Unique human-readable reference'),
  ownerName: z.string().min(1),
  ownerEmail: z.email(),
  amount: z.number().int().min(-2147483648).max(2147483647).describe('Signed integer minor units'),
  currency: z.string().regex(/^[A-Z]{3}$/),
  updatedAt: z.string().datetime(),
  summary: z.string().min(1).describe('Short record summary'),
  status: S6TriggersStatusSchemaV1.describe('Record lifecycle status'),
  createdAt: z.string().datetime().describe('ISO creation timestamp'),
});

export const S6TriggersListInputSchemaV1 = z.object({
  limit: z.number().int().positive().max(100).describe('Number of records to return'),
  offset: z.number().int().nonnegative().describe('Starting offset'),
  search: z.string().min(1).optional().describe('Optional record name search'),
  status: S6TriggersStatusSchemaV1.optional(),
  sortBy: z.enum([
    'id',
    'reference',
    'name',
    'ownerName',
    'status',
    'amount',
    'currency',
    'createdAt',
    'updatedAt',
  ]).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
});

export const S6TriggersListResponseSchemaV1 = z.object({
  items: z.array(S6TriggersListItemSchemaV1).describe('Returned service records'),
  total: z.number().int().nonnegative().describe('Total matching records'),
  limit: z.number().int().positive().max(100).describe('Requested page size'),
  offset: z.number().int().nonnegative().describe('Requested offset'),
  hasMore: z.boolean().describe('Whether more records are available'),
});

export const S6TriggersUpdateStatusInputSchemaV1 = z.object({
  id: z.number().int().positive().describe('Stable identifier'),
  status: S6TriggersStatusSchemaV1.describe('Next lifecycle status'),
});

export const S6TriggersUpdateStatusResponseSchemaV1 = S6TriggersListItemSchemaV1;

export type S6TriggersHealthV1 = z.infer<typeof S6TriggersHealthSchemaV1>;
export type S6TriggersListItemV1 = z.infer<typeof S6TriggersListItemSchemaV1>;
export type S6TriggersListInputV1 = z.infer<typeof S6TriggersListInputSchemaV1>;
export type S6TriggersListResponseV1 = z.infer<typeof S6TriggersListResponseSchemaV1>;
export type S6TriggersUpdateStatusInputV1 = z.infer<
  typeof S6TriggersUpdateStatusInputSchemaV1
>;
export type S6TriggersUpdateStatusResponseV1 = z.infer<
  typeof S6TriggersUpdateStatusResponseSchemaV1
>;

/**
 * S6Triggers contract — Version 1.
 *
 * Extend this with your own procedures as the service grows.
 */
export const S6TriggersContractV1 = {
  // Request-time identity proof; demo data procedures below remain public.
  // Access metadata describes guarded posture. An explicit service-wide public opt-out
  // skips those guards: session returns 200 with authenticated: false without a principal.
  session: baseContract
    .route({ method: 'POST', path: '/s6-triggers/session' })
    .meta({ access: { authentication: 'required' } })
    .output(z.object({ authenticated: z.boolean() })),
  health: {
    check: baseContract
      .route({ method: 'GET' })
      .meta({ access: { authentication: 'none' } })
      .input(z.object({}).optional())
      .output(S6TriggersHealthSchemaV1),
  },
  list: baseContract
    .route({ method: 'POST' })
    .meta({ access: { authentication: 'none' } })
    .input(S6TriggersListInputSchemaV1)
    .output(S6TriggersListResponseSchemaV1),
  updateStatus: baseContract
    .route({ method: 'POST' })
    .meta({ access: { authentication: 'none' } })
    .input(S6TriggersUpdateStatusInputSchemaV1)
    .output(S6TriggersUpdateStatusResponseSchemaV1),
};

/**
 * Implemented contract ready for `.handler()` binding in the service router.
 */
export const S6TriggersV1 = implement(S6TriggersContractV1);
