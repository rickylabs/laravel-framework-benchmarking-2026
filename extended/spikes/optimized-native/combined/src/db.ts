import postgres from 'postgres';
import type { ChirpDto, ChirpsPageDto } from './contracts.ts';

const PAGE_SIZE = 50;

export async function ensureEnterpriseSchemaAndSeed(connectionString: string): Promise<void> {
  const sql = postgres(connectionString, { max: 2, prepare: false });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        await sql`SELECT 1`;
        break;
      } catch (err) {
        if (i === 39) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS "authors" (
        "id" SERIAL PRIMARY KEY,
        "username" VARCHAR(255) NOT NULL,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS "chirps" (
        "id" SERIAL PRIMARY KEY,
        "text" VARCHAR(255) NOT NULL,
        "status" VARCHAR(32) NOT NULL DEFAULT 'published',
        "author_id" INTEGER NOT NULL REFERENCES "authors"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS "chirps_author_id_index" ON "chirps" ("author_id");
      CREATE INDEX IF NOT EXISTS "chirps_status_id_desc_idx" ON "chirps" ("status", "id" DESC);
      CREATE TABLE IF NOT EXISTS "idempotency_records" (
        "principal" TEXT NOT NULL,
        "idempotency_key" TEXT NOT NULL,
        "request_hash" TEXT NOT NULL,
        "chirp_id" INTEGER NOT NULL,
        "response_json" TEXT NOT NULL,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY ("principal", "idempotency_key")
      );
      CREATE TABLE IF NOT EXISTS "netscript_command_outbox" (
        "id" TEXT PRIMARY KEY,
        "execution_id" TEXT NOT NULL,
        "command_name" TEXT NOT NULL,
        "command_version" INTEGER NOT NULL,
        "destination" TEXT NOT NULL,
        "topic" TEXT NOT NULL,
        "payload_json" TEXT NOT NULL,
        "dedupe_key" TEXT NOT NULL,
        "correlation_id" TEXT NOT NULL,
        "traceparent" TEXT,
        "tracestate" TEXT,
        "available_at" TIMESTAMPTZ(3) NOT NULL,
        "attempt_count" INTEGER NOT NULL DEFAULT 0 CHECK ("attempt_count" >= 0),
        "claim_token" TEXT,
        "claim_until" TIMESTAMPTZ(3),
        "published_at" TIMESTAMPTZ(3),
        "terminal_at" TIMESTAMPTZ(3),
        "last_failure" TEXT,
        "acceptance_identity" VARCHAR(256),
        "accepted_at" TIMESTAMPTZ(3),
        CONSTRAINT "command_outbox_acceptance" CHECK (("acceptance_identity" IS NULL) = ("accepted_at" IS NULL)),
        CONSTRAINT "command_outbox_lease" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
      );
      CREATE INDEX IF NOT EXISTS "command_outbox_due" ON "netscript_command_outbox" ("available_at") WHERE "published_at" IS NULL AND "terminal_at" IS NULL;
      CREATE TABLE IF NOT EXISTS "audit_log" (
        "id" SERIAL PRIMARY KEY,
        "chirp_id" INTEGER NOT NULL UNIQUE,
        "status" TEXT NOT NULL DEFAULT 'processed',
        "trace_id" TEXT NOT NULL,
        "attempts" INTEGER NOT NULL DEFAULT 1,
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS "stream_events" (
        "seq" BIGSERIAL PRIMARY KEY,
        "chirp_id" INTEGER NOT NULL,
        "event_type" TEXT NOT NULL DEFAULT 'chirp.created',
        "payload" TEXT NOT NULL,
        "txid" xid8 NOT NULL DEFAULT pg_current_xact_id(),
        "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS "revoked_tokens" (
        "token_hash" VARCHAR(64) PRIMARY KEY,
        "revoked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await sql.begin(async (tx) => {
      const aIds = Array.from({ length: 10 }, (_, i) => i + 1);
      const aNames = aIds.map((i) => `author-${i}`);
      await tx`
        INSERT INTO "authors" ("id", "username")
        SELECT * FROM unnest(${aIds}::int[], ${aNames}::text[])
        ON CONFLICT ("id") DO NOTHING
      `;

      const existing = await tx<{ cnt: string }[]>`SELECT COUNT(*)::text AS cnt FROM "chirps"`;
      if (Number(existing[0]?.cnt ?? 0) === 0) {
        const cIds = Array.from({ length: 200 }, (_, i) => i + 1);
        const cTexts = cIds.map((i) => `Seed enterprise chirp #${i}`);
        const cAuthors = cIds.map((i) => ((i - 1) % 10) + 1);
        await tx`
          INSERT INTO "chirps" ("id", "text", "author_id", "status", "created_at", "updated_at")
          SELECT id, txt, aid, 'published', '2026-01-01T00:00:00.000Z'::timestamptz, '2026-01-01T00:00:00.000Z'::timestamptz
          FROM unnest(${cIds}::int[], ${cTexts}::text[], ${cAuthors}::int[]) AS v(id, txt, aid)
          ON CONFLICT ("id") DO NOTHING
        `;
      }
      await tx.unsafe(`
        SELECT setval(pg_get_serial_sequence('authors', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "authors"), 1), 1), true);
        SELECT setval(pg_get_serial_sequence('chirps', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "chirps"), 1), 1), true);
      `);
    });
  } finally {
    await sql.end();
  }
}

interface JoinedRow {
  id: number;
  text: string;
  author_id: number;
  created_at: Date;
  updated_at: Date;
  author_username: string;
}

function toDto(r: JoinedRow): ChirpDto {
  const cAt = r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at);
  const uAt = r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at);
  return {
    id: Number(r.id),
    text: r.text,
    author_id: Number(r.author_id),
    created_at: cAt,
    updated_at: uAt,
    author: { id: Number(r.author_id), username: r.author_username },
  };
}

export function createEnterprisePgRepo(connectionString: string, maxConnections: number) {
  const sql = postgres(connectionString, {
    max: maxConnections,
    prepare: true,
    idle_timeout: 30,
  });

  const authorNameCache = new Map<number, string>();

  async function resolveAuthorName(tx: postgres.TransactionSql, authorId: number): Promise<string | null> {
    const cached = authorNameCache.get(authorId);
    if (cached !== undefined) return cached;
    const rows = await tx<{ username: string }[]>`SELECT "username" FROM "authors" WHERE "id" = ${authorId}`;
    if (rows.length === 0) return null;
    authorNameCache.set(authorId, rows[0].username);
    return rows[0].username;
  }

  return {
    sql,
    async warmAuthorCache(): Promise<void> {
      const rows = await sql<{ id: number; username: string }[]>`SELECT "id", "username" FROM "authors"`;
      for (const r of rows) authorNameCache.set(Number(r.id), r.username);
    },

    async getPage(page: number): Promise<ChirpsPageDto | null> {
      const offset = (page - 1) * PAGE_SIZE;
      const [cntRows, rows] = await Promise.all([
        sql<{ cnt: string }[]>`SELECT COUNT(*)::text AS cnt FROM "chirps" WHERE "status" = 'published'`,
        sql<JoinedRow[]>`
          SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
          FROM "chirps" c
          INNER JOIN "authors" a ON a.id = c.author_id
          WHERE c.status = 'published'
          ORDER BY c.id DESC
          LIMIT ${PAGE_SIZE} OFFSET ${offset}
        `,
      ]);
      const count = Number(cntRows[0]?.cnt ?? 0);
      const lastPage = count === 0 ? 1 : Math.ceil(count / PAGE_SIZE);
      if (page > lastPage) return null;
      return {
        items: rows.map(toDto),
        count,
        page,
        next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
        previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
      };
    },

    async getById(id: number): Promise<ChirpDto | null> {
      const rows = await sql<JoinedRow[]>`
        SELECT c.id, c.text, c.author_id, c.created_at, c.updated_at, a.username AS author_username
        FROM "chirps" c
        INNER JOIN "authors" a ON a.id = c.author_id
        WHERE c.id = ${id} AND c.status = 'published'
      `;
      return rows.length > 0 ? toDto(rows[0]) : null;
    },

    async checkIdempotencyFast(principal: string, key: string): Promise<{ requestHash: string; responseJson: string } | null> {
      const rows = await sql<{ request_hash: string; response_json: string }[]>`
        SELECT "request_hash", "response_json"
        FROM "idempotency_records"
        WHERE "principal" = ${principal} AND "idempotency_key" = ${key}
      `;
      if (rows.length === 0) return null;
      return { requestHash: rows[0].request_hash, responseJson: rows[0].response_json };
    },

    async createChirpTx(params: {
      text: string;
      authorId: number;
      principal: string;
      idempotencyKey?: string;
      reqHash: string;
      traceId: string;
      traceparent: string;
    }): Promise<
      | { kind: 'created'; dto: ChirpDto; serialized: string; seq: number }
      | { kind: 'replay'; responseJson: string }
      | { kind: 'conflict' }
      | { kind: 'invalid_author' }
    > {
      return await sql.begin(async (tx) => {
        if (params.idempotencyKey) {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${params.principal} || ':' || ${params.idempotencyKey}, 0))`;
          const existing = await tx<{ request_hash: string; response_json: string }[]>`
            SELECT "request_hash", "response_json"
            FROM "idempotency_records"
            WHERE "principal" = ${params.principal} AND "idempotency_key" = ${params.idempotencyKey}
          `;
          if (existing.length > 0) {
            if (existing[0].request_hash !== params.reqHash) return { kind: 'conflict' as const };
            return { kind: 'replay' as const, responseJson: existing[0].response_json };
          }
        }

        const username = await resolveAuthorName(tx, params.authorId);
        if (!username) return { kind: 'invalid_author' as const };

        const inserted = await tx<{ id: number; text: string; author_id: number; created_at: Date; updated_at: Date }[]>`
          INSERT INTO "chirps" ("text", "author_id", "status")
          VALUES (${params.text}, ${params.authorId}, 'published')
          RETURNING "id", "text", "author_id", "created_at", "updated_at"
        `;
        const row = inserted[0]!;
        const dto: ChirpDto = {
          id: Number(row.id),
          text: row.text,
          author_id: Number(row.author_id),
          created_at: row.created_at.toISOString(),
          updated_at: row.updated_at.toISOString(),
          author: { id: params.authorId, username },
        };
        const serialized = JSON.stringify(dto);
        const obxId = `obx-${crypto.randomUUID()}`;
        const outboxPayload = JSON.stringify({ chirpId: dto.id, poisonJob: false });

        // Pipeline all 3 transaction writes simultaneously over the same PG transaction socket!
        const [streamRows] = await Promise.all([
          tx<{ seq: string }[]>`
            INSERT INTO "stream_events" ("chirp_id", "event_type", "payload")
            VALUES (${dto.id}, 'chirp.created', ${serialized})
            RETURNING "seq"::text AS seq
          `,
          tx`
            INSERT INTO "netscript_command_outbox"
            ("id","execution_id","command_name","command_version","destination","topic","payload_json","dedupe_key","correlation_id","traceparent","tracestate","available_at")
            VALUES (${obxId}, ${`exec-${dto.id}`}, 'chirps.create', 1, 'audit_log', 'chirp.created', ${outboxPayload}, ${`chirp:${dto.id}`}, ${params.traceId}, ${params.traceparent}, NULL, NOW())
          `,
          params.idempotencyKey
            ? tx`
                INSERT INTO "idempotency_records" ("principal","idempotency_key","request_hash","chirp_id","response_json")
                VALUES (${params.principal}, ${params.idempotencyKey}, ${params.reqHash}, ${dto.id}, ${serialized})
              `
            : Promise.resolve(),
        ]);

        return {
          kind: 'created' as const,
          dto,
          serialized,
          seq: Number(streamRows[0]!.seq),
        };
      });
    },

    async getRevokedHashes(): Promise<string[]> {
      const rows = await sql<{ token_hash: string }[]>`SELECT "token_hash" FROM "revoked_tokens"`;
      return rows.map((r) => r.token_hash);
    },

    async close(): Promise<void> {
      await sql.end();
    },
  };
}

export function startBatchedOutboxWorker(connectionString: string, replicaId: string) {
  const sql = postgres(connectionString, { max: 2, prepare: true });
  let stopped = false;
  let timer: number | null = null;
  let running = false;

  const drainOnce = async (): Promise<number> => {
    let totalProcessed = 0;
    while (!stopped) {
      const batchProcessed = await sql.begin(async (tx) => {
        const claimed = await tx<{ id: string; payload_json: string; correlation_id: string }[]>`
          SELECT "id", "payload_json", "correlation_id"
          FROM "netscript_command_outbox"
          WHERE "published_at" IS NULL AND "terminal_at" IS NULL AND "available_at" <= NOW()
          ORDER BY "available_at" ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 64
        `;
        if (claimed.length === 0) return 0;
        const ids: string[] = [];
        const chirpIds: number[] = [];
        const traceIds: string[] = [];
        for (const row of claimed) {
          ids.push(row.id);
          const payload = JSON.parse(row.payload_json) as { chirpId: number };
          chirpIds.push(Number(payload.chirpId));
          traceIds.push(row.correlation_id);
        }
        await Promise.all([
          tx`
            INSERT INTO "audit_log" ("chirp_id", "status", "trace_id", "attempts")
            SELECT c_id, 'processed', t_id, 1
            FROM unnest(${chirpIds}::int[], ${traceIds}::text[]) AS v(c_id, t_id)
            ON CONFLICT ("chirp_id") DO NOTHING
          `,
          tx`
            UPDATE "netscript_command_outbox"
            SET "published_at" = NOW(),
                "accepted_at" = NOW(),
                "acceptance_identity" = ${replicaId},
                "attempt_count" = "attempt_count" + 1
            WHERE "id" = ANY(${ids}::text[])
          `,
        ]);
        return claimed.length;
      });
      totalProcessed += batchProcessed;
      if (batchProcessed < 64) break;
    }
    return totalProcessed;
  };

  const loop = async () => {
    if (stopped) return;
    running = true;
    try {
      await drainOnce();
    } catch (err) {
      console.error('[outbox-worker] error:', err);
    } finally {
      running = false;
      if (!stopped) {
        timer = setTimeout(() => void loop(), 25);
      }
    }
  };

  void loop();

  return {
    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      while (running) await new Promise((r) => setTimeout(r, 10));
      await sql.end();
    },
  };
}
