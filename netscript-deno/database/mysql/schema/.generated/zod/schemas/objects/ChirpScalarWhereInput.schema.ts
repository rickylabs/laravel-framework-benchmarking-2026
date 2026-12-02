import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { IntFilterObjectSchema as IntFilterObjectSchema } from './IntFilter.schema.ts';
import { StringFilterObjectSchema as StringFilterObjectSchema } from './StringFilter.schema.ts';
import { DateTimeFilterObjectSchema as DateTimeFilterObjectSchema } from './DateTimeFilter.schema.ts'

const makeSchema = () => z.object({
  AND: z.union([z.lazy(() => z.lazy(() => ChirpScalarWhereInputObjectSchema)), z.lazy(() => z.lazy(() => ChirpScalarWhereInputObjectSchema)).array()]).optional(),
  get OR(){ return z.lazy(() => z.lazy(() => ChirpScalarWhereInputObjectSchema)).array().optional(); },
  NOT: z.union([z.lazy(() => z.lazy(() => ChirpScalarWhereInputObjectSchema)), z.lazy(() => z.lazy(() => ChirpScalarWhereInputObjectSchema)).array()]).optional(),
  id: z.union([IntFilterObjectSchema, z.number().int()]).optional(),
  text: z.union([StringFilterObjectSchema, z.string()]).optional(),
  author_id: z.union([IntFilterObjectSchema, z.number().int()]).optional(),
  created_at: z.union([DateTimeFilterObjectSchema, z.coerce.date()]).optional(),
  updated_at: z.union([DateTimeFilterObjectSchema, z.coerce.date()]).optional()
}).strict();
export const ChirpScalarWhereInputObjectSchema: z.ZodType<Prisma.ChirpScalarWhereInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpScalarWhereInput>;
export const ChirpScalarWhereInputObjectZodSchema = makeSchema();
