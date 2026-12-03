<!-- Proposed Title: TypeScript-first defineContract() breaks isolatedDeclarations (TS9010/TS2883) and incurs heavy baseline type-check cost -->

### Package and version

- `@prisma/orm-postgres@8.0.0-rc.28`
- `@prisma/orm-family-sql@8.0.0-rc.28`
- `@prisma/orm-framework@8.0.0-rc.28`
- `@prisma/orm-target-postgres@8.0.0-rc.28`
- `prisma@8.0.0-rc.39`
- `typescript@5.9.3` (and Deno `2.9.8` / TypeScript `6.0.3`)

### What happened?

Two type-system issues affect even small 2-model schemas (`User`, `Post`) without chained `.include()` calls:

#### 1. `defineContract()` cannot be exported under `isolatedDeclarations: true`

Exporting a TypeScript-authored contract (`export const contract = defineContract(...)`) fails declaration check / emit under both `tsc 5.9.3` and `deno check` (`TypeScript 6.0.3`):

- `tsc --strict --isolatedDeclarations --declaration --emitDeclarationOnly` fails with `TS9010`:

```text
repro-isolated-decl.ts:9:14 - error TS9010: Variable must have an explicit type annotation with --isolatedDeclarations.

9 export const contract = defineContract(
               ~~~~~~~~

  repro-isolated-decl.ts:9:14
    9 export const contract = defineContract(
                   ~~~~~~~~
    Add a type annotation to the variable contract.


Found 1 error in repro-isolated-decl.ts:9
```

- In `@prisma/orm-postgres/dist/contract-builder.d.mts:152-164, 202-207, 730`, `defineContract` returns `PostgresResult<...>`, which is an **unexported** internal type alias (not in line `730`'s `export { ... }` list). Users cannot write an explicit annotation for `contract` without reconstructing the entire generic result type.
- Under `deno check` with `"isolatedDeclarations": true`, checking `repro-isolated-decl.ts` fails with **15 errors** (`TS9010` / `TS9027` plus `14x TS2883` leaking unexported hashed `.d.mts` paths from `@prisma/orm-framework`, `@prisma/orm-family-sql`, `@prisma/orm-target-postgres`, and `temporal-spec`):

```text
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'ColumnDefault' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/types-Cg3NoNFB-BkFyEy2j.d.mts'. This is likely not portable. A type annotation is necessary.
export const contract = defineContract(
             ~~~~~~~~
    at file:///<workdir>/repro-isolated-decl.ts:9:14

TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'Contract' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/contract-types-CiKWIMfr-By-toUdn.d.mts'. This is likely not portable. A type annotation is necessary.
...
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'ContractExecutionSection' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/contract-types-CiKWIMfr-By-toUdn.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'ExtensionPackRef' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/framework-components-DKJQ4alZ-gzEpA3X5.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'ForeignKeyIndex' from 'file:///<workdir>/node_modules/@prisma/orm-family-sql/dist/foreign-key-qkDFfG8t-TaK_GYWR.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'Instant' from 'file:///<workdir>/node_modules/temporal-spec/index.d.ts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'JsonValue' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/types-Cg3NoNFB-BkFyEy2j.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'NamespaceId' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/domain-envelope-CU8IJvDH-CpPtMFaD.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'PgInterval' from 'file:///<workdir>/node_modules/@prisma/orm-target-postgres/dist/codecs-BttOxm7v-Bg7ybHIE.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'PlainDate' from 'file:///<workdir>/node_modules/temporal-spec/index.d.ts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'PlainDateTime' from 'file:///<workdir>/node_modules/temporal-spec/index.d.ts'. This is likely not portable. A type annotation is necessary.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'PlainTime' from 'file:///<workdir>/node_modules/temporal-spec/index.d.ts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'ReferentialAction' from 'file:///<workdir>/node_modules/@prisma/orm-family-sql/dist/foreign-key-qkDFfG8t-TaK_GYWR.d.mts'.
TS2883 [ERROR]: The inferred type of 'contract' cannot be named without a reference to 'StorageHashBase' from 'file:///<workdir>/node_modules/@prisma/orm-framework/dist/types-Cg3NoNFB-BkFyEy2j.d.mts'.
TS9010 [ERROR]: Variable must have an explicit type annotation with --isolatedDeclarations.
TS9027 [ERROR]:     Add a type annotation to the variable contract.

Found 15 errors.
```

(Even on an **emitted** `contract.d.ts`, exporting an unannotated query function like `export function getPlainPost(db: PostgresClient<Contract>, id: number) { return db.orm.public.Post.where({ id }).first(); }` triggers `TS9007` in `tsc` and `TS2883` in `deno check` referencing unexported `Varchar` from `node_modules/@prisma/orm-target-postgres/dist/codec-types-B-OBDw_P-CBflZnmD.d.mts`.)

#### 2. High baseline type-check cost on a 2-table schema (even with zero `.include()` calls)

Measured with `tsc 5.9.3 --strict --noEmit --target es2022 --module nodenext --moduleResolution nodenext --diagnostics`:

| File / Scenario | `--skipLibCheck` | Files | Lines | Types | Instantiations | Memory | Total time |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `defineContract` only (`repro-isolated-decl.ts`) | Yes | 470 | 142,980 | 29,768 | 93,285 | 208,554K | 1.26s |
| `defineContract` only (`repro-isolated-decl.ts`) | No | 470 | 142,980 | 193,578 | 470,042 | 447,778K | 4.16s |
| Emitted `Contract` + `postgres()` client only (0 queries) | Yes | 473 | 140,764 | 43,152 | 344,142 | 199,448K | 2.07s |
| Emitted `Contract` + 1 plain `where({ id }).first()` (0 `.include()`) | Yes | 473 | 140,773 | 48,594 | 360,638 | 214,025K | 1.80s |
| Emitted `Contract` + 1 `.include('author').first()` (`repro-emitted-usage.ts`) | Yes | 473 | 140,773 | 48,908 | 362,945 | 215,381K | 1.53s |
| Emitted `Contract` + 1 `.include('author').first()` (`repro-emitted-usage.ts`) | No | 473 | 140,773 | 222,366 | 800,830 | 499,894K | 4.42s |

Single-line-edit incremental `deno check` latency (10 trials, appending a trailing comment):

- Standalone 20-line emitted-contract client (`repro-emitted-usage.ts`, `8.0.0-rc.28`): **`p50 = 1,961.3 ms`, `p95 = 2,380.1 ms`**, `mean = 1,979.7 ms` (`[2217.1, 2001, 1961.3, 1951.7, 2380.1, 2145.9, 2133.4, 1756.3, 1721.1, 1528.9]`).
- Standalone `defineContract` (`repro-isolated-decl.ts` with `isolatedDeclarations: false`, `8.0.0-rc.28`): **`p50 = 1,559.9 ms`, `p95 = 1,879.0 ms`**, `mean = 1,606.7 ms`.
- Equivalent 2-table PostgreSQL HTTP service benchmark (`8.0.0-rc.27` vs Prisma 7 baseline on the same codebase): **`2,213.3 ms` p50** (`2,720.9 ms` p95) vs **`930.3 ms` p50** (`1,006.9 ms` p95) on Prisma 7 (`2.38x` slower).

Just referencing `postgres({ contract, url })` with `PostgresClient<Contract>` on a 2-model contract pulls ~470 declaration files (~140k+ lines) and `344,142` type instantiations (`--skipLibCheck`) before writing any queries.

### What did you expect to happen?

- `export const contract = defineContract(...)` should either work cleanly with `isolatedDeclarations: true` (or expose an exported/nameable contract type alias so explicit annotations do not leak hashed internal `.d.mts` paths from `@prisma/orm-framework`, `@prisma/orm-family-sql`, `@prisma/orm-target-postgres`, and `temporal-spec`).
- `PostgresClient<Contract>` and `db.orm.<ns>.<Model>` on a 2-table schema should not instantiate ~344k types / ~140k declaration lines on every type-check.

### Minimal reproduction

#### A. `repro-isolated-decl.ts` (self-contained, 41 lines)

```ts
import {
  autoincrement,
  defineContract,
  now,
  postgres18,
  postgresDriver,
} from '@prisma/orm-postgres/contract-builder';

export const contract = defineContract(
  { requiredCapabilities: [...postgres18, ...postgresDriver] },
  ({ field, model, rel, type }) => {
    const User = model('User', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        username: field.column(type.String({ storage: 'varchar', length: 255 })),
      },
    }).sql({ table: 'users' });

    const Post = model('Post', {
      fields: {
        id: field.column(type.Int()).id().default(autoincrement()),
        title: field.column(type.String({ storage: 'varchar', length: 255 })),
        authorId: field.column(type.Int()).column('author_id'),
        createdAt: field.column(type.DateTime()).column('created_at').default(now()),
      },
      relations: {
        author: rel.belongsTo(User, { from: 'authorId', to: 'id' }),
      },
    }).sql(({ cols, constraints }) => ({
      table: 'posts',
      indexes: [constraints.index([cols.authorId], { name: 'posts_author_id_idx' })],
    }));

    return {
      models: {
        User: User.relations({ posts: rel.hasMany(Post, { by: 'authorId' }) }),
        Post,
      },
    };
  },
);
```

`deno.json`:

```json
{
  "nodeModulesDir": "manual",
  "compilerOptions": {
    "strict": true,
    "isolatedDeclarations": true,
    "lib": ["deno.ns", "dom"]
  }
}
```

Commands:

```sh
npm install @prisma/orm-postgres@8.0.0-rc.28 typescript@5.9.3

# TypeScript 5.9.3 (fails TS9010):
npx tsc --strict --isolatedDeclarations --declaration --emitDeclarationOnly \
  --outDir /tmp/tsc-iso-out --noEmit false --target es2022 \
  --module nodenext --moduleResolution nodenext repro-isolated-decl.ts

# Deno 2.9.8 (fails TS9010 + TS9027 + 14x TS2883):
deno check repro-isolated-decl.ts
```

#### B. Baseline instantiation / incremental type-check repro (`repro-emitted-usage.ts`, after `npx prisma contract emit` using `prisma@8.0.0-rc.39` + `@prisma/orm-toolchain@8.0.0-rc.28`)

```ts
import postgres from '@prisma/orm-postgres/runtime';
import type { PostgresClient } from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

export const contract: Contract = contractFromJson<Contract>(contractJson);

export function createClient(url: string): PostgresClient<Contract> {
  return postgres({ contract, url });
}

export async function getPostWithAuthor(
  db: PostgresClient<Contract>,
  id: number,
): Promise<{ readonly id: number; readonly title: string; readonly author: { readonly username: string } } | null> {
  const row = await db.orm.public.Post.where({ id }).include('author').first();
  if (!row) return null;
  return { id: row.id, title: row.title, author: { username: row.author.username } };
}
```

```sh
npx tsc --strict --skipLibCheck --noEmit --target es2022 --module nodenext \
  --moduleResolution nodenext --diagnostics repro-emitted-usage.ts
```

### Environment

- **OS:** Linux `6.18.34+` (`x86_64`)
- **Node / TypeScript:** `v24.20.0` / `typescript@5.9.3`
- **Deno:** `2.9.8` (`typescript 6.0.3`)

### Additional context

- Distinct from `prisma/orm#31161` and PR `#31162`, which address exponential type-checking blowup on chained `.include()` calls. Here, **zero** `.include()` calls already require ~470 declaration files (~140k+ lines) and `344k-360k` type instantiations (`--skipLibCheck`) on a 2-table schema, causing `2.1x-2.4x` slower incremental `deno check` times than Prisma 7 (`1,961 ms-2,213 ms` vs `930 ms` p50), and `defineContract()` itself cannot pass `isolatedDeclarations: true` without leaking unexported internal `.d.mts` paths.
