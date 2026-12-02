import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { api, type Query } from "encore.dev/api";
import { currentRequest, type APICallMeta } from "encore.dev";
import { getHeaderValue, hashToken, HttpError, type AuthIdentity } from "../shared/auth.js";
import {
  checkAndConsumeQuota,
  closeRedisClient,
  getCachedJson,
  getChirpCacheGeneration,
  getListCacheVersion,
  invalidateChirpAndListCache,
  notifyStreamEvent,
  setCachedJson,
} from "../shared/redis.js";
import { getActiveTraceId, getActiveTraceparent, shutdownTelemetry } from "../shared/telemetry.js";
import type {
  AuditResponse,
  ChirpDTO,
  DlqItemDTO,
  DlqPayloadDTO,
  DlqResponse,
  ListChirpsResponse,
  RevokeTokenResponse,
  WorkflowRunResponse,
} from "../shared/types.js";
import {
  db,
  hasTagsColumn,
  loadRevokedTokensIntoMemory,
  mapChirpRow,
  persistTokenRevocation,
  type ChirpJoinRow,
} from "./db.js";
import { startOutboxWorker, stopOutboxWorker, wakeOutboxWorker } from "./outbox-worker.js";
import {
  handleSseStream,
  notifyLocalSseClients,
  revokeLocalSseClients,
  startSseCoordinator,
  stopSseCoordinator,
} from "./sse.js";
import { runPublishSaga, startTemporalWorker, stopTemporalWorker } from "./temporal/worker.js";

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE);

interface ListChirpsRequest {
  page?: Query<number>;
}

interface GetChirpRequest {
  id: number;
}

interface CreateChirpRequest {
  text?: string;
  authorId?: number;
  poisonJob?: boolean;
  tags?: string | null;
}

interface PatchChirpRequest {
  id: number;
  text?: string;
}

interface PublishWorkflowRequest {
  text?: string;
  authorId?: number;
  failAtStep?: string;
}

interface GetWorkflowRequest {
  runId: string;
}

interface GetAuditRequest {
  chirpId: number;
}

interface RevokeTokenRequest {
  token?: string;
}

interface CountRow {
  count: number;
}

interface IdempotencyRow {
  payload_hash: string;
  chirp_id: number | bigint;
  response_json: ChirpDTO | string;
}

interface AuthorRow {
  id: number | bigint;
  username: string;
}

function getMiddlewareAuth(): AuthIdentity {
  const req = currentRequest();
  const auth = req?.type === "api-call"
    ? (req.middlewareData?.auth as AuthIdentity | undefined)
    : undefined;
  if (!auth) {
    throw new HttpError(401, "UNAUTHORIZED", "Missing authentication context.");
  }
  return auth;
}

function setResponseMeta(status?: number, headers?: Record<string, string>): void {
  const req = currentRequest();
  if (req?.type !== "api-call" || !req.middlewareData) {
    return;
  }
  if (typeof status === "number") {
    req.middlewareData.status = status;
  }
  if (headers) {
    const existing = (req.middlewareData.headers as Record<string, string> | undefined) ?? {};
    req.middlewareData.headers = { ...existing, ...headers };
  }
}

function getQuotaConfig(): { max: number; windowSeconds: number } {
  const maxRaw = Number.parseInt(process.env.QUOTA_MAX_REQUESTS || "10000", 10);
  const winRaw = Number.parseInt(process.env.QUOTA_WINDOW_SECONDS || "60", 10);
  return {
    max: Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 10000,
    windowSeconds: Number.isFinite(winRaw) && winRaw > 0 ? winRaw : 60,
  };
}

function validateChirpText(text: unknown): string {
  if (typeof text !== "string") {
    throw new HttpError(422, "VALIDATION_ERROR", "Field 'text' must be a string.");
  }
  const trimmed = text.trim();
  if (trimmed.length < 1 || trimmed.length > 280) {
    throw new HttpError(
      422,
      "VALIDATION_ERROR",
      "Field 'text' must be between 1 and 280 non-whitespace characters.",
    );
  }
  return trimmed;
}

function parseOptionalAuthorId(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return 1;
  }
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new HttpError(422, "VALIDATION_ERROR", "Field 'authorId' must be a positive integer.");
  }
  return raw;
}

function canonicalPayloadHash(payload: {
  text: string;
  authorId: number;
  poisonJob: boolean;
  tags: string | null;
}): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function parseJsonField<T>(val: T | string): T {
  if (typeof val === "string") {
    return JSON.parse(val) as T;
  }
  return val;
}

export const list = api(
  { expose: true, method: "GET", path: "/api/v1/chirps" },
  async (params: ListChirpsRequest): Promise<ListChirpsResponse> => {
    const page = params.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE) {
      throw new HttpError(422, "VALIDATION_ERROR", "Page must be a positive integer within range.");
    }

    const ver = await getListCacheVersion();
    const cacheKey = `chirper:chirps:v${ver}:p${page}`;
    const cached = await getCachedJson<ListChirpsResponse>(cacheKey);
    if (cached) {
      setResponseMeta(200, { "X-Cache": "HIT" });
      return cached;
    }

    const countRow = await db.queryRow<CountRow>`
      SELECT COUNT(*)::int AS count FROM chirps WHERE status = 'published'
    `;
    const count = Number(countRow?.count ?? 0);
    const lastPage = count > 0 ? Math.ceil(count / PAGE_SIZE) : 1;
    if (page > lastPage) {
      throw new HttpError(404, "NOT_FOUND", "Invalid page.");
    }

    const offset = (page - 1) * PAGE_SIZE;
    const rows = await db.queryAll<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.created_at,
        c.updated_at,
        (to_jsonb(c) ->> 'tags') AS tags,
        a.username AS author_username
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      WHERE c.status = 'published'
      ORDER BY c.id DESC
      LIMIT ${PAGE_SIZE} OFFSET ${offset}
    `;

    const response: ListChirpsResponse = {
      count,
      page,
      next: page < lastPage ? `/api/v1/chirps?page=${page + 1}` : null,
      previous: page > 1 ? `/api/v1/chirps?page=${page - 1}` : null,
      items: rows.map(mapChirpRow),
    };

    await setCachedJson(cacheKey, response, 60);
    setResponseMeta(200, { "X-Cache": "MISS" });
    return response;
  },
);

export const show = api(
  { expose: true, method: "GET", path: "/api/v1/chirps/:id" },
  async ({ id }: GetChirpRequest): Promise<ChirpDTO> => {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new HttpError(404, "NOT_FOUND", "Chirp not found.");
    }

    const gen = await getChirpCacheGeneration(id);
    const cacheKey = `chirper:chirp:${id}:g${gen}`;
    const cached = await getCachedJson<ChirpDTO>(cacheKey);
    if (cached) {
      setResponseMeta(200, { "X-Cache": "HIT" });
      return cached;
    }

    const row = await db.queryRow<ChirpJoinRow>`
      SELECT
        c.id,
        c.text,
        c.author_id,
        c.created_at,
        c.updated_at,
        (to_jsonb(c) ->> 'tags') AS tags,
        a.username AS author_username
      FROM chirps c
      INNER JOIN authors a ON a.id = c.author_id
      WHERE c.id = ${id} AND c.status = 'published'
      LIMIT 1
    `;
    if (!row) {
      throw new HttpError(404, "NOT_FOUND", "Chirp not found.");
    }

    const dto = mapChirpRow(row);
    await setCachedJson(cacheKey, dto, 60);
    setResponseMeta(200, { "X-Cache": "MISS" });
    return dto;
  },
);

export const create = api(
  { expose: true, method: "POST", path: "/api/v1/chirps", tags: ["auth:writer"] },
  async (params: CreateChirpRequest): Promise<ChirpDTO> => {
    const identity = getMiddlewareAuth();
    const trimmedText = validateChirpText(params.text);
    const authorId = parseOptionalAuthorId(params.authorId);
    const poisonJob = Boolean(params.poisonJob);
    if (params.tags !== undefined && params.tags !== null && typeof params.tags !== "string") {
      throw new HttpError(422, "VALIDATION_ERROR", "Field 'tags' must be a string or null.");
    }
    const tags = params.tags ?? null;

    const author = await db.queryRow<AuthorRow>`
      SELECT id, username FROM authors WHERE id = ${authorId} LIMIT 1
    `;
    if (!author) {
      throw new HttpError(422, "VALIDATION_ERROR", `Author ${authorId} does not exist.`);
    }

    const req = currentRequest() as APICallMeta | undefined;
    const rawIdem = getHeaderValue(req?.headers, "idempotency-key")?.trim();
    const idempotencyKey = rawIdem && rawIdem.length > 0 ? rawIdem : null;
    const payloadHash = canonicalPayloadHash({
      text: trimmedText,
      authorId,
      poisonJob,
      tags,
    });

    if (idempotencyKey) {
      const existing = await db.queryRow<IdempotencyRow>`
        SELECT payload_hash, chirp_id, response_json
        FROM idempotency_keys
        WHERE principal = ${identity.userID} AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new HttpError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used with a different request payload.",
          );
        }
        setResponseMeta(200);
        return parseJsonField(existing.response_json);
      }
    }

    const quota = getQuotaConfig();
    const quotaRes = await checkAndConsumeQuota(identity.userID, quota.max, quota.windowSeconds);
    if (!quotaRes.allowed) {
      throw new HttpError(
        429,
        "RATE_LIMITED",
        "Write rate quota exceeded.",
        { "Retry-After": String(quotaRes.retryAfterSec) },
      );
    }

    const activeTraceId = getActiveTraceId();
    const activeTraceparent = getActiveTraceparent();
    const shouldWriteTags = tags !== null ? await hasTagsColumn(true) : false;

    let createdDto: ChirpDTO | null = null;
    let streamSeq: number | null = null;
    let replayedDto: ChirpDTO | null = null;

    await using tx = await db.begin();
    if (idempotencyKey) {
      await tx.exec`
        SELECT pg_advisory_xact_lock(hashtextextended(${`${identity.userID}:${idempotencyKey}`}, 0))
      `;
      const existingInTx = await tx.queryRow<IdempotencyRow>`
        SELECT payload_hash, chirp_id, response_json
        FROM idempotency_keys
        WHERE principal = ${identity.userID} AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      if (existingInTx) {
        if (existingInTx.payload_hash !== payloadHash) {
          throw new HttpError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used with a different request payload.",
          );
        }
        replayedDto = parseJsonField(existingInTx.response_json);
      }
    }

    if (replayedDto) {
      await tx.rollback();
      setResponseMeta(200);
      return replayedDto;
    }

    const inserted = shouldWriteTags
      ? await tx.queryRow<{
        id: number | bigint;
        text: string;
        author_id: number | bigint;
        created_at: Date | string;
        updated_at: Date | string;
        tags: string | null;
      }>`
          INSERT INTO chirps (text, author_id, status, tags)
          VALUES (${trimmedText}, ${authorId}, 'published', ${tags})
          RETURNING id, text, author_id, created_at, updated_at, tags
        `
      : await tx.queryRow<{
        id: number | bigint;
        text: string;
        author_id: number | bigint;
        created_at: Date | string;
        updated_at: Date | string;
      }>`
          INSERT INTO chirps (text, author_id, status)
          VALUES (${trimmedText}, ${authorId}, 'published')
          RETURNING id, text, author_id, created_at, updated_at
        `;

    if (!inserted) {
      throw new Error("Failed to insert chirp row.");
    }

    createdDto = mapChirpRow({
      id: inserted.id,
      text: inserted.text,
      author_id: inserted.author_id,
      created_at: inserted.created_at,
      updated_at: inserted.updated_at,
      tags: "tags" in inserted ? (inserted.tags as string | null) : null,
      author_username: author.username,
    });

    const outboxPayload = {
      chirpId: createdDto.id,
      poisonJob,
      traceId: activeTraceId,
      traceparent: activeTraceparent,
      text: createdDto.text,
      authorId: createdDto.author_id,
    };

    await tx.exec`
      INSERT INTO outbox_events (chirp_id, event_type, payload, status, attempts, trace_id)
      VALUES (${createdDto.id}, 'chirp.created', ${JSON.stringify(outboxPayload)}::jsonb, 'pending', 0, ${activeTraceId})
    `;

    const streamRow = await tx.queryRow<{ seq: number | bigint }>`
      INSERT INTO stream_events (chirp_id, event_type, payload)
      VALUES (${createdDto.id}, 'chirp.created', ${JSON.stringify(createdDto)}::jsonb)
      RETURNING seq
    `;
    streamSeq = streamRow ? Number(streamRow.seq) : null;

    if (idempotencyKey) {
      await tx.exec`
        INSERT INTO idempotency_keys (principal, idempotency_key, payload_hash, chirp_id, response_json)
        VALUES (${identity.userID}, ${idempotencyKey}, ${payloadHash}, ${createdDto.id}, ${JSON.stringify(createdDto)}::jsonb)
      `;
    }

    await tx.commit();

    await invalidateChirpAndListCache(createdDto.id);
    if (streamSeq !== null) {
      await notifyStreamEvent(streamSeq);
      notifyLocalSseClients();
    }
    wakeOutboxWorker();

    setResponseMeta(201);
    return createdDto;
  },
);

export const update = api(
  { expose: true, method: "PATCH", path: "/api/v1/chirps/:id", tags: ["auth:writer"] },
  async (params: PatchChirpRequest): Promise<ChirpDTO> => {
    getMiddlewareAuth();
    if (!Number.isSafeInteger(params.id) || params.id < 1) {
      throw new HttpError(404, "NOT_FOUND", "Chirp not found.");
    }
    const trimmedText = validateChirpText(params.text);

    const updated = await db.queryRow<ChirpJoinRow>`
      UPDATE chirps c
      SET text = ${trimmedText}, updated_at = NOW()
      FROM authors a
      WHERE c.id = ${params.id}
        AND c.status = 'published'
        AND a.id = c.author_id
      RETURNING
        c.id,
        c.text,
        c.author_id,
        c.created_at,
        c.updated_at,
        (to_jsonb(c) ->> 'tags') AS tags,
        a.username AS author_username
    `;
    if (!updated) {
      throw new HttpError(404, "NOT_FOUND", "Chirp not found.");
    }

    await invalidateChirpAndListCache(params.id);
    return mapChirpRow(updated);
  },
);

export const publishWorkflow = api(
  { expose: true, method: "POST", path: "/api/v1/workflows/publish", tags: ["auth:writer"] },
  async (params: PublishWorkflowRequest): Promise<WorkflowRunResponse> => {
    getMiddlewareAuth();
    const trimmedText = validateChirpText(params.text);
    const authorId = parseOptionalAuthorId(params.authorId);

    if (
      params.failAtStep !== undefined &&
      params.failAtStep !== null &&
      params.failAtStep !== "index" &&
      params.failAtStep !== "notify"
    ) {
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        "Field 'failAtStep' must be 'index' or 'notify' when supplied.",
      );
    }

    const author = await db.queryRow<AuthorRow>`
      SELECT id, username FROM authors WHERE id = ${authorId} LIMIT 1
    `;
    if (!author) {
      throw new HttpError(422, "VALIDATION_ERROR", `Author ${authorId} does not exist.`);
    }

    const runId = `wf-${randomUUID()}`;
    const result = await runPublishSaga({
      runId,
      text: trimmedText,
      authorId,
      failAtStep: params.failAtStep as "index" | "notify" | undefined,
      traceId: getActiveTraceId(),
      traceparent: getActiveTraceparent(),
    });

    setResponseMeta(result.state === "completed" ? 201 : 200);
    return result;
  },
);

export const getWorkflow = api(
  { expose: true, method: "GET", path: "/api/v1/workflows/:runId", tags: ["auth:any"] },
  async ({ runId }: GetWorkflowRequest): Promise<WorkflowRunResponse> => {
    getMiddlewareAuth();
    const row = await db.queryRow<{
      id: string;
      state: string;
      chirp_id: number | bigint | null;
      steps: string[] | string;
    }>`
      SELECT id, state, chirp_id, steps
      FROM workflow_runs
      WHERE id = ${runId}
      LIMIT 1
    `;
    if (!row) {
      throw new HttpError(404, "NOT_FOUND", "Workflow run not found.");
    }
    return {
      id: row.id,
      state: row.state,
      steps: parseJsonField(row.steps),
      chirp_id: row.chirp_id !== null ? Number(row.chirp_id) : null,
    };
  },
);

export const streamChirps = api.raw(
  { expose: true, method: "GET", path: "/api/v1/stream/chirps" },
  (req, resp) => {
    void handleSseStream(req, resp);
  },
);

export const getAudit = api(
  { expose: true, method: "GET", path: "/api/v1/admin/audit/:chirpId", tags: ["auth:admin"] },
  async ({ chirpId }: GetAuditRequest): Promise<AuditResponse> => {
    getMiddlewareAuth();
    if (!Number.isSafeInteger(chirpId) || chirpId < 1) {
      throw new HttpError(404, "NOT_FOUND", "Audit log entry not found.");
    }
    const row = await db.queryRow<{
      chirp_id: number | bigint;
      status: string;
      trace_id: string;
      attempts: number;
    }>`
      SELECT chirp_id, status, trace_id, attempts
      FROM audit_log
      WHERE chirp_id = ${chirpId}
      LIMIT 1
    `;
    if (!row) {
      throw new HttpError(404, "NOT_FOUND", "Audit log entry not found.");
    }
    return {
      chirp_id: Number(row.chirp_id),
      status: row.status,
      trace_id: row.trace_id,
      attempts: Number(row.attempts),
    };
  },
);

export const getDlq = api(
  { expose: true, method: "GET", path: "/api/v1/admin/dlq", tags: ["auth:admin"] },
  async (): Promise<DlqResponse> => {
    getMiddlewareAuth();
    const rows = await db.queryAll<{
      id: number | bigint;
      chirp_id: number | bigint;
      attempts: number;
      last_error: string;
      payload: DlqPayloadDTO | string;
    }>`
      SELECT id, chirp_id, attempts, last_error, payload
      FROM dead_letter_jobs
      ORDER BY id ASC
      LIMIT 200
    `;
    const items: DlqItemDTO[] = rows.map((r) => ({
      id: Number(r.id),
      chirp_id: Number(r.chirp_id),
      attempts: Number(r.attempts),
      last_error: r.last_error,
      payload: parseJsonField(r.payload),
    }));
    return { items };
  },
);

export const revokeTokenEndpoint = api(
  { expose: true, method: "POST", path: "/api/v1/admin/tokens/revoke", tags: ["auth:admin"] },
  async (params: RevokeTokenRequest): Promise<RevokeTokenResponse> => {
    getMiddlewareAuth();
    if (typeof params.token !== "string" || params.token.trim().length === 0) {
      throw new HttpError(422, "VALIDATION_ERROR", "Field 'token' must be a non-empty string.");
    }
    const tokenHash = hashToken(params.token.trim());
    await persistTokenRevocation(tokenHash);
    revokeLocalSseClients(tokenHash);
    return { revoked: true };
  },
);

let cachedOpenApiJson: string | null = null;

function loadOpenApiSpec(): string {
  if (cachedOpenApiJson) {
    return cachedOpenApiJson;
  }
  const specPath = path.resolve(process.cwd(), "openapi.json");
  if (fs.existsSync(specPath)) {
    cachedOpenApiJson = fs.readFileSync(specPath, "utf8");
    return cachedOpenApiJson;
  }
  return JSON.stringify({
    openapi: "3.0.0",
    info: { title: "chirper-enterprise-encore", version: "1.0.0" },
    paths: {},
  });
}

export const openapiSpec = api.raw(
  { expose: true, method: "GET", path: "/api/openapi.json" },
  (_req, resp) => {
    const body = loadOpenApiSpec();
    resp.writeHead(200, { "Content-Type": "application/json" });
    resp.end(body);
  },
);

// Start background workers ONLY in the chirps-service container on main thread.
if (process.env.ENCORE_ROLE === "chirps" && isMainThread) {
  void loadRevokedTokensIntoMemory();
  void startSseCoordinator();
  startOutboxWorker();
  startTemporalWorker();

  const shutdown = () => {
    void Promise.allSettled([
      stopOutboxWorker(),
      stopTemporalWorker(),
      stopSseCoordinator(),
      closeRedisClient(),
      shutdownTelemetry(),
    ]);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
