import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { NestedIntWithAggregatesFilterObjectSchema as NestedIntWithAggregatesFilterObjectSchema } from './NestedIntWithAggregatesFilter.schema.ts';
import { NestedIntFilterObjectSchema as NestedIntFilterObjectSchema } from './NestedIntFilter.schema.ts';
import { NestedFloatFilterObjectSchema as NestedFloatFilterObjectSchema } from './NestedFloatFilter.schema.ts'

const makeSchema = () => z.object({
  equals: z.number().int().optional(),
  in: z.number().int().array().optional(),
  notIn: z.number().int().array().optional(),
  lt: z.number().int().optional(),
  lte: z.number().int().optional(),
  gt: z.number().int().optional(),
  gte: z.number().int().optional(),
  not: z.union([z.number().int(), NestedIntWithAggregatesFilterObjectSchema]).optional(),
  _count: z.optional(z.lazy(() => NestedIntFilterObjectSchema)),
  _avg: z.optional(z.lazy(() => NestedFloatFilterObjectSchema)),
  _sum: z.optional(z.lazy(() => NestedIntFilterObjectSchema)),
  _min: z.optional(z.lazy(() => NestedIntFilterObjectSchema)),
  _max: z.optional(z.lazy(() => NestedIntFilterObjectSchema))
}).strict();
export const IntWithAggregatesFilterObjectSchema: z.ZodType<Prisma.IntWithAggregatesFilter> = makeSchema() as unknown as z.ZodType<Prisma.IntWithAggregatesFilter>;
export const IntWithAggregatesFilterObjectZodSchema = makeSchema();
