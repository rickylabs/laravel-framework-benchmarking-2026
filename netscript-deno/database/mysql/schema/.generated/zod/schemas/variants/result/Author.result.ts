import * as z from 'zod/v4';
// prettier-ignore
export const AuthorResultSchema = z.object({
    id: z.number().int(),
    username: z.string(),
    created_at: z.date(),
    updated_at: z.date(),
    chirps: z.array(z.unknown())
}).strict();

export type AuthorResultType = z.infer<typeof AuthorResultSchema>;
