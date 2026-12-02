// This file is seeded by netscript init and replaced by database code generation.

import { z } from 'zod';

export const ExampleRecordSchema = z.object({
  id: z.number().int(),
  reference: z.string(),
  name: z.string(),
  ownerName: z.string(),
  ownerEmail: z.string(),
  status: z.string(),
  amount: z.number().int(),
  currency: z.string(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export const ExampleRecordCreateInput = z.object({
  name: z.string(),
  reference: z.string().optional(),
  ownerName: z.string().optional(),
  ownerEmail: z.string().optional(),
  status: z.string().optional(),
  amount: z.number().int().optional(),
  currency: z.string().optional(),
});

export const ExampleRecordUpdateInput = ExampleRecordCreateInput.partial();
