# NestJS 11 Canonical Default Implementation Notes

## Architecture & Stack

`nestjs/` implements the Chirper API using NestJS's canonical out-of-the-box
production stack:

- **HTTP adapter:** `@nestjs/platform-express` (default Express adapter) with
  global `ValidationPipe({ transform: true, whitelist: true })`.
- **ORM & driver:** `@nestjs/typeorm` + `typeorm` (`Author` and `Chirp`
  `@Entity()` models) backed by `mysql2` (`connectionLimit: DB_MAX_CONNECTIONS ?? 20`,
  `allowPublicKeyRetrieval: true` for MySQL 8.4 `caching_sha2_password` over
  non-TLS Docker bridge TCP).
- **Queries:** `ChirpsService.list` runs `chirpRepo.count()` followed by
  `createQueryBuilder('chirp').leftJoinAndSelect('chirp.author', 'author').orderBy('chirp.id', 'DESC').skip(offset).take(50).getMany()`,
  avoiding N+1 author lookups while returning exact pagination and nested author DTOs.
- **Compilation:** Built ahead-of-time via `nest build` into CommonJS `dist/main.js`
  and `dist/migrate.js`.

## Non-Native Additives Required

NestJS core does not bundle an ORM, database driver, validation library, or
OpenAPI/migration toolchain. Reaching Chirper parity required adding:

- `typeorm`, `@nestjs/typeorm`, `mysql2` (ORM + MySQL 8.4 pool)
- `reflect-metadata`, `rxjs` (DI / decorator runtime peer requirements)
- `class-validator`, `class-transformer` (DTO query validation via `ValidationPipe`)
- Custom `src/migrate.ts` DDL + idempotent seed script (`chirper-nestjs migrate`),
  since TypeORM's `synchronize: true` is unsafe for production and does not seed fixtures.

## Non-Benched Tuned Variants (Intentionally Omitted)

To measure canonical ecosystem defaults fairly without micro-optimization bias,
the following faster non-default variants were intentionally **not** used:

- `@nestjs/platform-fastify` (replaces Express with Fastify)
- Prisma, Kysely, Drizzle, or raw `mysql2/promise` SQL bypassing TypeORM entity hydration
- Custom cluster workers / Node `worker_threads` or hand-written `JSON.stringify` fast serializers
