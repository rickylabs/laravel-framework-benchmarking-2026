import * as z from 'zod/v4';

export const AuthorOrderByRelevanceFieldEnumSchema = z.enum(['username'])

export type AuthorOrderByRelevanceFieldEnum = z.infer<typeof AuthorOrderByRelevanceFieldEnumSchema>;