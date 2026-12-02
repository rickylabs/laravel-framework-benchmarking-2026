import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { IntFilterObjectSchema as IntFilterObjectSchema } from './IntFilter.schema.ts';
import { StringFilterObjectSchema as StringFilterObjectSchema } from './StringFilter.schema.ts';
import { DateTimeFilterObjectSchema as DateTimeFilterObjectSchema } from './DateTimeFilter.schema.ts'

const makeSchema = () => z.object({
  AND: z.union([z.lazy(() => z.lazy(() => AuthorWhereInputObjectSchema)), z.lazy(() => z.lazy(() => AuthorWhereInputObjectSchema)).array()]).optional(),
  get OR(){ return z.lazy(() => z.lazy(() => AuthorWhereInputObjectSchema)).array().optional(); },
  NOT: z.union([z.lazy(() => z.lazy(() => AuthorWhereInputObjectSchema)), z.lazy(() => z.lazy(() => AuthorWhereInputObjectSchema)).array()]).optional(),
  id: z.union([IntFilterObjectSchema, z.number().int()]).optional(),
  username: z.union([StringFilterObjectSchema, z.string().max(255)]).optional(),
  created_at: z.union([DateTimeFilterObjectSchema, z.coerce.date()]).optional(),
  updated_at: z.union([DateTimeFilterObjectSchema, z.coerce.date()]).optional()
}).strict();
export const AuthorWhereInputObjectSchema: z.ZodType<Prisma.AuthorWhereInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorWhereInput>;
export const AuthorWhereInputObjectZodSchema = makeSchema();
