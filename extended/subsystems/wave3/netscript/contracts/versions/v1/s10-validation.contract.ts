/**
 * S10Validation contract — Version 1
 *
 * Shared type surface between the s10-validation service and any caller.
 * Using `@orpc/contract` here means the server-side handler and any
 * generated client will automatically stay in type-lockstep.
 */

import { z } from 'zod';
import { baseContract } from '@netscript/contracts';
import { implement } from '@orpc/server';

export const S10ValidationHealthSchemaV1 = z.object({
  status: z.enum(['healthy', 'unhealthy', 'degraded']).describe('Service health status'),
  service: z.string().describe('Service name'),
  version: z.string().describe('Service version'),
  timestamp: z.string().datetime().describe('ISO timestamp'),
  uptime: z.number().int().nonnegative().optional().describe('Uptime in seconds'),
});

export const S10ValidationStatusesV1 = [
  'pending',
  'awaiting_payment',
  'paid',
  'shipped',
  'refunded',
  'cancelled',
] as const;
export const S10ValidationStatusSchemaV1 = z.enum(S10ValidationStatusesV1);

export const S10ValidationListItemSchemaV1 = z.object({
  id: z.number().int().positive().describe('Stable identifier'),
  name: z.string().min(1).describe('Display name'),
  reference: z.string().min(1).describe('Unique human-readable reference'),
  ownerName: z.string().min(1),
  ownerEmail: z.email(),
  amount: z.number().int().min(-2147483648).max(2147483647).describe('Signed integer minor units'),
  currency: z.string().regex(/^[A-Z]{3}$/),
  updatedAt: z.string().datetime(),
  summary: z.string().min(1).describe('Short record summary'),
  status: S10ValidationStatusSchemaV1.describe('Record lifecycle status'),
  createdAt: z.string().datetime().describe('ISO creation timestamp'),
});

export const S10ValidationListInputSchemaV1 = z.object({
  limit: z.number().int().positive().max(100).describe('Number of records to return'),
  offset: z.number().int().nonnegative().describe('Starting offset'),
  search: z.string().min(1).optional().describe('Optional record name search'),
  status: S10ValidationStatusSchemaV1.optional(),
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

export const S10ValidationListResponseSchemaV1 = z.object({
  items: z.array(S10ValidationListItemSchemaV1).describe('Returned service records'),
  total: z.number().int().nonnegative().describe('Total matching records'),
  limit: z.number().int().positive().max(100).describe('Requested page size'),
  offset: z.number().int().nonnegative().describe('Requested offset'),
  hasMore: z.boolean().describe('Whether more records are available'),
});

export const S10ValidationUpdateStatusInputSchemaV1 = z.object({
  id: z.number().int().positive().describe('Stable identifier'),
  status: S10ValidationStatusSchemaV1.describe('Next lifecycle status'),
});

export const S10ValidationUpdateStatusResponseSchemaV1 = S10ValidationListItemSchemaV1;

export type S10ValidationHealthV1 = z.infer<typeof S10ValidationHealthSchemaV1>;
export type S10ValidationListItemV1 = z.infer<typeof S10ValidationListItemSchemaV1>;
export type S10ValidationListInputV1 = z.infer<typeof S10ValidationListInputSchemaV1>;
export type S10ValidationListResponseV1 = z.infer<typeof S10ValidationListResponseSchemaV1>;
export type S10ValidationUpdateStatusInputV1 = z.infer<
  typeof S10ValidationUpdateStatusInputSchemaV1
>;
export type S10ValidationUpdateStatusResponseV1 = z.infer<
  typeof S10ValidationUpdateStatusResponseSchemaV1
>;

/**
 * S10Validation contract — Version 1.
 *
 * Extend this with your own procedures as the service grows.
 */
export const S10ValidationContractV1 = {
  // Request-time identity proof; demo data procedures below remain public.
  // Access metadata describes guarded posture. An explicit service-wide public opt-out
  // skips those guards: session returns 200 with authenticated: false without a principal.
  session: baseContract
    .route({ method: 'POST', path: '/s10-validation/session' })
    .meta({ access: { authentication: 'required' } })
    .output(z.object({ authenticated: z.boolean() })),
  health: {
    check: baseContract
      .route({ method: 'GET' })
      .meta({ access: { authentication: 'none' } })
      .input(z.object({}).optional())
      .output(S10ValidationHealthSchemaV1),
  },
  list: baseContract
    .route({ method: 'POST' })
    .meta({ access: { authentication: 'none' } })
    .input(S10ValidationListInputSchemaV1)
    .output(S10ValidationListResponseSchemaV1),
  updateStatus: baseContract
    .route({ method: 'POST' })
    .meta({ access: { authentication: 'none' } })
    .input(S10ValidationUpdateStatusInputSchemaV1)
    .output(S10ValidationUpdateStatusResponseSchemaV1),
};

/**
 * Implemented contract ready for `.handler()` binding in the service router.
 */
export const S10ValidationV1 = implement(S10ValidationContractV1);
