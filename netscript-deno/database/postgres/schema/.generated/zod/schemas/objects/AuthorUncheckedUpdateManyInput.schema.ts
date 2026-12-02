import * as z from 'zod/v4';
import type { Prisma } from '../../../client.ts';
import { IntFieldUpdateOperationsInputObjectSchema as IntFieldUpdateOperationsInputObjectSchema } from './IntFieldUpdateOperationsInput.schema.ts';
import { StringFieldUpdateOperationsInputObjectSchema as StringFieldUpdateOperationsInputObjectSchema } from './StringFieldUpdateOperationsInput.schema.ts';
import { DateTimeFieldUpdateOperationsInputObjectSchema as DateTimeFieldUpdateOperationsInputObjectSchema } from './DateTimeFieldUpdateOperationsInput.schema.ts'

const makeSchema = () => z.object({
  id: z.union([z.number().int(), IntFieldUpdateOperationsInputObjectSchema]).optional(),
  username: z.union([z.string().max(255), StringFieldUpdateOperationsInputObjectSchema]).optional(),
  created_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional(),
  updated_at: z.union([z.coerce.date(), DateTimeFieldUpdateOperationsInputObjectSchema]).optional()
}).strict();
export const AuthorUncheckedUpdateManyInputObjectSchema: z.ZodType<Prisma.AuthorUncheckedUpdateManyInput> = makeSchema() as unknown as z.ZodType<Prisma.AuthorUncheckedUpdateManyInput>;
export const AuthorUncheckedUpdateManyInputObjectZodSchema = makeSchema();
