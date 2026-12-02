import * as z from 'zod/v4';

export const AuthorSchema = z.object({
  id: z.number().int(),
  username: z.string(),
  created_at: z.date(),
  updated_at: z.date(),
});

export type AuthorType = z.infer<typeof AuthorSchema>;
