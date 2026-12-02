# Next.js App Router Canonical Default Implementation Notes

## Architecture & Stack

`nextjs/` implements the Chirper API using Next.js's canonical App Router +
standalone production deployment + Prisma ORM stack:

- **HTTP / Routing:** Next.js 16 App Router (`output: 'standalone'`, serving
  via `node server.js` on `0.0.0.0:8000`) with dynamic Route Handlers:
  - `src/app/up/route.ts` (`GET /up`)
  - `src/app/api/v1/chirps/route.ts` (`GET /api/v1/chirps`)
  - `src/app/api/v1/chirps/[id]/route.ts` (`GET /api/v1/chirps/:id`)
- **ORM & Driver:** Prisma 7 (`prisma@7.10.1`, `@prisma/client@7.10.1`) with
  `@prisma/adapter-mariadb@7.10.1` (`mariadb@3.5.4`), configured via
  `connectionLimit: DB_MAX_CONNECTIONS ?? 20`, `allowPublicKeyRetrieval: true`
  (required for MySQL 8.4 `caching_sha2_password` over non-TLS Docker TCP),
  and `timezone: 'Z'`.
- **Queries:** Canonical `prisma.chirp.count()` + `prisma.chirp.findMany({ include: { author: true }, orderBy: { id: 'desc' }, take: 50, skip: offset })`
  and `prisma.chirp.findUnique({ where: { id }, include: { author: true } })`.
- **Migrations & Seed:** Real Prisma schema (`prisma/schema.prisma`) + SQL
  migration (`prisma/migrations/20261117000000_init/migration.sql`) executed
  idempotently by `dist/migrate.js` (`chirper-nextjs migrate`), keeping the
  `prisma` CLI out of the standalone production runtime image.

## Non-Native Additives & Framework Gaps

Next.js is a full-stack React/web framework rather than a batteries-included
backend API platform. Achieving Chirper parity required adding:

- `prisma`, `@prisma/client`, `@prisma/adapter-mariadb`, `mariadb` (ORM + MySQL 8.4 driver)
- Custom URL/query/param validation and error JSON formatting inside every Route Handler
- Custom `src/migrate.ts` runner (`tsconfig.migrate.json`) for zero-CLI container migration + seeding
- Manual `serverExternalPackages` + `dynamic = 'force-dynamic'` + `HOSTNAME=0.0.0.0` boilerplate
- No built-in OpenAPI 3.1 schema generation, typed client SDK, RPC layer, durable queues, or rate limiting

## Non-Benched Alternatives (Intentionally Omitted)

To reflect canonical Next.js + Prisma defaults without micro-optimization bias,
the following alternatives were intentionally **not** used:

- Drizzle ORM, Kysely, or raw `mysql2/promise` SQL bypassing Prisma
- Next.js Edge Runtime or legacy Pages Router (`pages/api/*`)
- Prisma `relationLoadStrategy: 'join'` preview optimization
- Custom HTTP server bypassing Next.js `standalone` `server.js`
