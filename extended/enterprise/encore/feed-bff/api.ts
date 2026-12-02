import { api, type Query } from "encore.dev/api";
import { currentRequest, type APICallMeta } from "encore.dev";
import { getHeaderValue, HttpError } from "../shared/auth.js";
import { withClientSpan } from "../shared/telemetry.js";
import type { ChirpDTO, ErrorEnvelope, FeedResponse, ListChirpsResponse } from "../shared/types.js";

interface GetFeedRequest {
  page?: Query<number>;
}

interface CreateFeedChirpRequest {
  text?: string;
  authorId?: number;
  poisonJob?: boolean;
  tags?: string | null;
}

function getChirpsServiceUrl(): string {
  return (process.env.CHIRPS_SERVICE_URL?.trim() || "http://proxy:8001").replace(/\/+$/, "");
}

function setResponseMeta(status: number, headers?: Record<string, string>): void {
  const req = currentRequest();
  if (req?.type !== "api-call" || !req.middlewareData) {
    return;
  }
  req.middlewareData.status = status;
  if (headers) {
    req.middlewareData.headers = headers;
  }
}

export const getFeed = api(
  { expose: true, method: "GET", path: "/api/v1/feed" },
  async (params: GetFeedRequest): Promise<FeedResponse> => {
    const page = params.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new HttpError(422, "VALIDATION_ERROR", "Page must be a positive integer.");
    }

    const baseUrl = getChirpsServiceUrl();
    const targetUrl = `${baseUrl}/api/v1/chirps?page=${page}`;

    return await withClientSpan(
      "HTTP GET chirps-service /api/v1/chirps",
      {
        "http.request.method": "GET",
        "url.full": targetUrl,
        "peer.service": "chirps-service",
      },
      async (traceHeaders) => {
        const res = await fetch(targetUrl, {
          method: "GET",
          headers: {
            Accept: "application/json",
            ...traceHeaders,
          },
        });
        const text = await res.text();
        if (!res.ok) {
          let errBody: Partial<ErrorEnvelope> = {};
          try {
            errBody = JSON.parse(text) as Partial<ErrorEnvelope>;
          } catch {
            // ignore non-json upstream response
          }
          throw new HttpError(
            res.status,
            errBody.code || "UPSTREAM_ERROR",
            errBody.message || `Upstream chirps-service returned HTTP ${res.status}`,
          );
        }

        const list = JSON.parse(text) as ListChirpsResponse;
        setResponseMeta(200);
        return {
          items: list.items,
          count: list.count,
          page,
          next: list.next ? `/api/v1/feed?page=${page + 1}` : null,
          previous: list.previous ? `/api/v1/feed?page=${page - 1}` : null,
          source: "bff",
        };
      },
    );
  },
);

export const createFeedChirp = api(
  { expose: true, method: "POST", path: "/api/v1/feed/chirps" },
  async (params: CreateFeedChirpRequest): Promise<ChirpDTO> => {
    const req = currentRequest() as APICallMeta | undefined;
    const authorization = getHeaderValue(req?.headers, "authorization");
    const idempotencyKey = getHeaderValue(req?.headers, "idempotency-key");
    const baseUrl = getChirpsServiceUrl();
    const targetUrl = `${baseUrl}/api/v1/chirps`;

    return await withClientSpan(
      "HTTP POST chirps-service /api/v1/chirps",
      {
        "http.request.method": "POST",
        "url.full": targetUrl,
        "peer.service": "chirps-service",
      },
      async (traceHeaders) => {
        const outboundHeaders: Record<string, string> = {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...traceHeaders,
        };
        if (authorization) {
          outboundHeaders["Authorization"] = authorization;
        }
        if (idempotencyKey) {
          outboundHeaders["Idempotency-Key"] = idempotencyKey;
        }

        const res = await fetch(targetUrl, {
          method: "POST",
          headers: outboundHeaders,
          body: JSON.stringify(params),
        });
        const bodyText = await res.text();
        if (!res.ok) {
          let errBody: Partial<ErrorEnvelope> = {};
          try {
            errBody = JSON.parse(bodyText) as Partial<ErrorEnvelope>;
          } catch {
            // ignore non-json upstream response
          }
          const retryAfter = res.headers.get("retry-after");
          const forwardHeaders = retryAfter ? { "Retry-After": retryAfter } : undefined;
          throw new HttpError(
            res.status,
            errBody.code || "UPSTREAM_ERROR",
            errBody.message || `Upstream chirps-service returned HTTP ${res.status}`,
            forwardHeaders,
          );
        }

        const dto = JSON.parse(bodyText) as ChirpDTO;
        setResponseMeta(res.status);
        return dto;
      },
    );
  },
);
