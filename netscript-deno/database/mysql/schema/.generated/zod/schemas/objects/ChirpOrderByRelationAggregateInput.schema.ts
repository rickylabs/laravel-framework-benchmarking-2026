import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { SortOrderSchema } from '../enums/SortOrder.schema.ts'

const makeSchema = () => z.object({
  _count: SortOrderSchema.optional()
}).strict();
export const ChirpOrderByRelationAggregateInputObjectSchema: z.ZodType<Prisma.ChirpOrderByRelationAggregateInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpOrderByRelationAggregateInput>;
export const ChirpOrderByRelationAggregateInputObjectZodSchema = makeSchema();
