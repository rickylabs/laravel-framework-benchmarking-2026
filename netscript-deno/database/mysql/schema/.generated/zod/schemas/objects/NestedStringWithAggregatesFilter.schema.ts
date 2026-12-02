import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { NestedIntFilterObjectSchema as NestedIntFilterObjectSchema } from './NestedIntFilter.schema.ts';
import { NestedStringFilterObjectSchema as NestedStringFilterObjectSchema } from './NestedStringFilter.schema.ts'

const makeSchema = () => z.object({
  equals: z.string().optional(),
  in: z.string().array().optional(),
  notIn: z.string().array().optional(),
  lt: z.string().optional(),
  lte: z.string().optional(),
  gt: z.string().optional(),
  gte: z.string().optional(),
  contains: z.string().optional(),
  startsWith: z.string().optional(),
  endsWith: z.string().optional(),
  search: z.string().optional(),
  not: z.union([z.string(), z.lazy(() => z.lazy(() => NestedStringWithAggregatesFilterObjectSchema))]).optional(),
  _count: z.optional(z.lazy(() => NestedIntFilterObjectSchema)),
  _min: z.optional(z.lazy(() => NestedStringFilterObjectSchema)),
  _max: z.optional(z.lazy(() => NestedStringFilterObjectSchema))
}).strict();
export const NestedStringWithAggregatesFilterObjectSchema: z.ZodType<Prisma.NestedStringWithAggregatesFilter> = makeSchema() as unknown as z.ZodType<Prisma.NestedStringWithAggregatesFilter>;
export const NestedStringWithAggregatesFilterObjectZodSchema = makeSchema();
