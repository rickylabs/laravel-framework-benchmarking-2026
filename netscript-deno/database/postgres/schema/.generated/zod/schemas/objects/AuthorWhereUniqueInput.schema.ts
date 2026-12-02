import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional()
}).strict();
export const AuthorWhereUniqueInputObjectSchema: z.ZodType<Prisma.AuthorWhereUniqueInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorWhereUniqueInput>;
export const AuthorWhereUniqueInputObjectZodSchema = makeSchema();
