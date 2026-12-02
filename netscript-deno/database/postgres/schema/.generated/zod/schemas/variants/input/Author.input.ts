import * as z from 'zod/v4';
// prettier-ignore
export const AuthorInputSchema = z.object({
    username: z.string(),
    created_at: z.date(),
    updated_at: z.date(),
    chirps: z.array(z.unknown())
}).strict();

export type AuthorInputType = z.infer<typeof AuthorInputSchema>;
