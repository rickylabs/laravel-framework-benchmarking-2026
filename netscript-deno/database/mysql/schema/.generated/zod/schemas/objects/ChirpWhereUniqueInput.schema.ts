import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';


const makeSchema = () => z.object({
  id: z.number().int().optional()
}).strict();
export const ChirpWhereUniqueInputObjectSchema: z.ZodType<Prisma.ChirpWhereUniqueInput> = makeSchema() as unknown as z.ZodType<Prisma.ChirpWhereUniqueInput>;
export const ChirpWhereUniqueInputObjectZodSchema = makeSchema();
