import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional(),
  username: z.string().max(255),
  created_at: z.coerce.date().optional(),
  updated_at: z.coerce.date().optional()
}).strict();
export const AuthorCreateManyInputObjectSchema: z.ZodType<Prisma.AuthorCreateManyInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorCreateManyInput>;
export const AuthorCreateManyInputObjectZodSchema = makeSchema();
