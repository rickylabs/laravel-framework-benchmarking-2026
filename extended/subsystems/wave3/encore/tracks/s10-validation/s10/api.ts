import { isMainThread } from "node:worker_threads";
import { api } from "encore.dev/api";
import { type APICallMeta, currentRequest } from "encore.dev";
import { HttpError } from "./encore.service.js";
import {
  ensureTelemetry,
  OTEL_ENABLED,
  shutdownTelemetry,
  withServerSpan,
} from "./telemetry.js";

export interface EchoAuthor {
  id: number;
  username: string;
  verified: boolean;
}

export interface EchoMetrics {
  likes: number;
  reposts: number;
}

export interface EchoNested {
  region: string;
  flags: boolean[];
}

export interface EchoItem {
  id: number;
  text: string;
  tags: string[];
  metrics: EchoMetrics;
  nested: EchoNested;
}

export interface EchoValidateRequest {
  requestId: string;
  author: EchoAuthor;
  items: EchoItem[];
}

export interface EchoValidateResponse {
  ok: boolean;
  count: number;
  checksum: number;
  data: EchoValidateRequest;
}

let validatedCount = 0;
let rejectedCount = 0;

function validateAndEcho(raw: EchoValidateRequest): EchoValidateResponse {
  if (typeof raw.requestId !== "string" || raw.requestId.trim().length === 0) {
    rejectedCount++;
    throw new HttpError(
      422,
      "VALIDATION_ERROR",
      "requestId must be a non-empty string.",
    );
  }

  const author = raw.author;
  if (
    !author ||
    typeof author.id !== "number" ||
    !Number.isSafeInteger(author.id) ||
    author.id < 1 ||
    typeof author.username !== "string" ||
    author.username.trim().length === 0 ||
    typeof author.verified !== "boolean"
  ) {
    rejectedCount++;
    throw new HttpError(
      422,
      "VALIDATION_ERROR",
      "author must have valid id, username, verified.",
    );
  }

  const items = raw.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 5000) {
    rejectedCount++;
    throw new HttpError(
      422,
      "VALIDATION_ERROR",
      "items must contain between 1 and 5000 entries.",
    );
  }

  let checksum = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      !item ||
      typeof item.id !== "number" ||
      !Number.isSafeInteger(item.id) ||
      item.id < 1
    ) {
      rejectedCount++;
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        `items[${i}].id must be int >= 1.`,
      );
    }
    if (
      typeof item.text !== "string" ||
      item.text.length === 0 ||
      item.text.length > 1000
    ) {
      rejectedCount++;
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        `items[${i}].text must be non-empty string <= 1000 chars.`,
      );
    }
    if (!Array.isArray(item.tags) || !item.tags.every((t) => typeof t === "string")) {
      rejectedCount++;
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        `items[${i}].tags must be string[].`,
      );
    }
    const metrics = item.metrics;
    if (
      !metrics ||
      typeof metrics.likes !== "number" ||
      !Number.isSafeInteger(metrics.likes) ||
      metrics.likes < 0 ||
      typeof metrics.reposts !== "number" ||
      !Number.isSafeInteger(metrics.reposts) ||
      metrics.reposts < 0
    ) {
      rejectedCount++;
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        `items[${i}].metrics must have non-negative integer likes and reposts.`,
      );
    }
    const nested = item.nested;
    if (
      !nested ||
      (nested.region !== "us" &&
        nested.region !== "eu" &&
        nested.region !== "apac") ||
      !Array.isArray(nested.flags) ||
      !nested.flags.every((f) => typeof f === "boolean")
    ) {
      rejectedCount++;
      throw new HttpError(
        422,
        "VALIDATION_ERROR",
        `items[${i}].nested must have valid region and boolean[] flags.`,
      );
    }
    checksum += item.id + metrics.likes;
  }

  validatedCount++;
  return {
    ok: true,
    count: items.length,
    checksum,
    data: {
      requestId: raw.requestId,
      author: {
        id: author.id,
        username: author.username,
        verified: author.verified,
      },
      items,
    },
  };
}

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<{ ok: boolean }> => {
    return { ok: true };
  },
);

export const echoValidate = api(
  {
    expose: true,
    method: "POST",
    path: "/echo/validate",
    bodyLimit: 4 * 1024 * 1024,
  },
  async (params: EchoValidateRequest): Promise<EchoValidateResponse> => {
    if (!OTEL_ENABLED) {
      return validateAndEcho(params);
    }
    const meta = currentRequest() as APICallMeta | undefined;
    return await withServerSpan(
      "POST /echo/validate",
      meta?.headers,
      {
        "http.request.method": "POST",
        "url.path": "/echo/validate",
      },
      () => validateAndEcho(params),
    );
  },
);

export const stats = api(
  { expose: true, method: "GET", path: "/stats" },
  async (): Promise<{
    validatedCount: number;
    rejectedCount: number;
    otelEnabled: boolean;
  }> => {
    return {
      validatedCount,
      rejectedCount,
      otelEnabled: OTEL_ENABLED,
    };
  },
);

if (process.env.WAVE3_RUNTIME === "1" && isMainThread) {
  ensureTelemetry();
  const stop = () => {
    void shutdownTelemetry();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
