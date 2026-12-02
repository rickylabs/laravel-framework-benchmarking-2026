import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { StringFieldUpdateOperationsInputObjectSchema as StringFieldUpdateOperationsInputObjectSchema } from './StringFieldUpdateOperationsInput.schema.ts';
import { DateTimeFieldUpdateOperationsInputObjectSchema as DateTimeFieldUpdateOperationsInputObjectSchema } from './DateTimeFieldUpdateOperationsInput.schema.ts'

const makeSchema = () => z.object({
  username: z.union([z.string().max(255), StringFieldUpdateOperationsInputObjectSchema]).optional(),
  created_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional(),
  updated_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional()
}).strict();
export const AuthorUpdateInputObjectSchema: z.ZodType<Prisma.AuthorUpdateInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorUpdateInput>;
export const AuthorUpdateInputObjectZodSchema = makeSchema();
