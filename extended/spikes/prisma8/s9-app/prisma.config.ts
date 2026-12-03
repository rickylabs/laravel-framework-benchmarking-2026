import { defineConfig as ormConfig, postgres18, postgresDriver } from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  orm: ormConfig({
    contract: {
      path: './src/prisma/contract.prisma',
      requiredCapabilities: [...postgres18, ...postgresDriver],
    },
    db: {
      connection:
        (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno?.env.get(
          'DATABASE_URL',
        ) ??
          globalThis.process?.env?.['DATABASE_URL'] ??
          'postgresql://postgres:postgres@127.0.0.1:5432/chirper',
    },
  }),
});
