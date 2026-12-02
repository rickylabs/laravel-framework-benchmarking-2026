import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional(),
  username: z.string().max(255),
  created_at: z.coerce.date().optional()
}).strict();
export const AuthorUncheckedCreateInputObjectSchema: z.ZodType<Prisma.AuthorUncheckedCreateInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorUncheckedCreateInput>;
export const AuthorUncheckedCreateInputObjectZodSchema = makeSchema();
