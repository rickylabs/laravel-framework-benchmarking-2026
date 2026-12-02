import * as z from 'zod/v4';

export const AuthorScalarFieldEnumSchema = z.enum(['id', 'username', 'created_at', 'updated_at'])

export type AuthorScalarFieldEnum = z.infer<typeof AuthorScalarFieldEnumSchema>;