import type { components } from "./schema.d.ts";

export type AuthorDTO = components["schemas"]["AuthorDTO"];
export type ChirpDTO = components["schemas"]["ChirpDTO"];
export type ChirpListResponse = components["schemas"]["ChirpListResponse"];
export type FeedResponse = components["schemas"]["FeedResponse"];
export type CreateChirpRequest = components["schemas"]["CreateChirpRequest"];
export type UpdateChirpRequest = components["schemas"]["UpdateChirpRequest"];
export type WorkflowPublishRequest = components["schemas"]["WorkflowPublishRequest"];
export type WorkflowRunResponse = components["schemas"]["WorkflowRunResponse"];
export type AuditResponse = components["schemas"]["AuditResponse"];
export type DlqItem = components["schemas"]["DlqItem"];
export type DlqResponse = components["schemas"]["DlqResponse"];
export type RevokeTokenRequest = components["schemas"]["RevokeTokenRequest"];
export type RevokeTokenResponse = components["schemas"]["RevokeTokenResponse"];
export type ErrorEnvelope = components["schemas"]["ErrorEnvelope"];
export type HealthResponse = components["schemas"]["HealthResponse"];

export interface ApiResult<T> {
  status: number;
  ok: boolean;
  data: T | null;
  error: ErrorEnvelope | null;
  headers: Headers;
}

export interface RequestOptions {
  token?: string;
  idempotencyKey?: string;
  traceparent?: string;
}

export class ChirperClient {
  readonly baseUrl: string;
  readonly defaultToken?: string;

  constructor(baseUrl: string, defaultToken?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.defaultToken = defaultToken;
  }

  private buildHeaders(opts?: RequestOptions, hasBody = false): Headers {
    const headers = new Headers({ Accept: "application/json" });
    if (hasBody) {
      headers.set("Content-Type", "application/json");
    }
    const token = opts?.token ?? this.defaultToken;
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    if (opts?.idempotencyKey) {
      headers.set("Idempotency-Key", opts.idempotencyKey);
    }
    if (opts?.traceparent) {
      headers.set("traceparent", opts.traceparent);
    }
    return headers;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<ApiResult<T>> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.buildHeaders(opts, body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (res.ok) {
      return {
        status: res.status,
        ok: true,
        data: parsed as T,
        error: null,
        headers: res.headers,
      };
    }
    return {
      status: res.status,
      ok: false,
      data: null,
      error: parsed as ErrorEnvelope | null,
      headers: res.headers,
    };
  }

  healthUp(): Promise<ApiResult<HealthResponse>> {
    return this.request<HealthResponse>("GET", "/up");
  }

  listChirps(page = 1): Promise<ApiResult<ChirpListResponse>> {
    return this.request<ChirpListResponse>("GET", `/api/v1/chirps?page=${page}`);
  }

  getChirp(id: number): Promise<ApiResult<ChirpDTO>> {
    return this.request<ChirpDTO>("GET", `/api/v1/chirps/${id}`);
  }

  createChirp(
    payload: CreateChirpRequest,
    opts?: RequestOptions,
  ): Promise<ApiResult<ChirpDTO>> {
    return this.request<ChirpDTO>("POST", "/api/v1/chirps", payload, opts);
  }

  updateChirp(
    id: number,
    payload: UpdateChirpRequest,
    opts?: RequestOptions,
  ): Promise<ApiResult<ChirpDTO>> {
    return this.request<ChirpDTO>("PATCH", `/api/v1/chirps/${id}`, payload, opts);
  }

  getFeed(page = 1): Promise<ApiResult<FeedResponse>> {
    return this.request<FeedResponse>("GET", `/api/v1/feed?page=${page}`);
  }

  createFeedChirp(
    payload: CreateChirpRequest,
    opts?: RequestOptions,
  ): Promise<ApiResult<ChirpDTO>> {
    return this.request<ChirpDTO>("POST", "/api/v1/feed/chirps", payload, opts);
  }

  publishWorkflow(
    payload: WorkflowPublishRequest,
    opts?: RequestOptions,
  ): Promise<ApiResult<WorkflowRunResponse>> {
    return this.request<WorkflowRunResponse>(
      "POST",
      "/api/v1/workflows/publish",
      payload,
      opts,
    );
  }

  getWorkflowRun(runId: string): Promise<ApiResult<WorkflowRunResponse>> {
    return this.request<WorkflowRunResponse>(
      "GET",
      `/api/v1/workflows/${encodeURIComponent(runId)}`,
    );
  }

  getAdminAudit(
    chirpId: number,
    opts?: RequestOptions,
  ): Promise<ApiResult<AuditResponse>> {
    return this.request<AuditResponse>(
      "GET",
      `/api/v1/admin/audit/${chirpId}`,
      undefined,
      opts,
    );
  }

  listAdminDlq(opts?: RequestOptions): Promise<ApiResult<DlqResponse>> {
    return this.request<DlqResponse>("GET", "/api/v1/admin/dlq", undefined, opts);
  }

  revokeToken(
    payload: RevokeTokenRequest,
    opts?: RequestOptions,
  ): Promise<ApiResult<RevokeTokenResponse>> {
    return this.request<RevokeTokenResponse>(
      "POST",
      "/api/v1/admin/tokens/revoke",
      payload,
      opts,
    );
  }
}
