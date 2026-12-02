import {
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from "@nestjs/common";
import { ensureTelemetry, OTEL_ENABLED, shutdownTelemetry } from "./telemetry";

export interface ValidatedItem {
  id: number;
  text: string;
  tags: string[];
  metrics: { likes: number; reposts: number };
  nested: { region: "us" | "eu" | "apac"; flags: boolean[] };
}

export interface ValidatedPayload {
  requestId: string;
  author: { id: number; username: string; verified: boolean };
  items: ValidatedItem[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

@Injectable()
export class S10Service implements OnModuleInit, OnModuleDestroy {
  private validatedCount = 0;
  private rejectedCount = 0;

  onModuleInit(): void {
    ensureTelemetry();
  }

  async onModuleDestroy(): Promise<void> {
    await shutdownTelemetry();
  }

  validateAndEcho(raw: unknown): {
    ok: true;
    count: number;
    checksum: number;
    data: ValidatedPayload;
  } {
    if (!isPlainObject(raw)) {
      this.rejectedCount++;
      throw new UnprocessableEntityException({
        code: "VALIDATION_ERROR",
        message: "Body must be a JSON object.",
      });
    }

    const requestId = raw.requestId;
    if (typeof requestId !== "string" || requestId.trim().length === 0) {
      this.rejectedCount++;
      throw new UnprocessableEntityException({
        code: "VALIDATION_ERROR",
        message: "requestId must be a non-empty string.",
      });
    }

    const author = raw.author;
    if (
      !isPlainObject(author) ||
      typeof author.id !== "number" ||
      !Number.isSafeInteger(author.id) ||
      author.id < 1 ||
      typeof author.username !== "string" ||
      author.username.trim().length === 0 ||
      typeof author.verified !== "boolean"
    ) {
      this.rejectedCount++;
      throw new UnprocessableEntityException({
        code: "VALIDATION_ERROR",
        message: "author must have valid id, username, verified.",
      });
    }

    const items = raw.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 5000) {
      this.rejectedCount++;
      throw new UnprocessableEntityException({
        code: "VALIDATION_ERROR",
        message: "items must contain between 1 and 5000 entries.",
      });
    }

    let checksum = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!isPlainObject(item)) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}] must be an object.`,
        });
      }
      if (
        typeof item.id !== "number" ||
        !Number.isSafeInteger(item.id) ||
        item.id < 1
      ) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}].id must be int >= 1.`,
        });
      }
      if (
        typeof item.text !== "string" ||
        item.text.length === 0 ||
        item.text.length > 1000
      ) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}].text must be non-empty string <= 1000 chars.`,
        });
      }
      if (
        !Array.isArray(item.tags) ||
        !item.tags.every((t) => typeof t === "string")
      ) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}].tags must be string[].`,
        });
      }
      const metrics = item.metrics;
      if (
        !isPlainObject(metrics) ||
        typeof metrics.likes !== "number" ||
        !Number.isSafeInteger(metrics.likes) ||
        metrics.likes < 0 ||
        typeof metrics.reposts !== "number" ||
        !Number.isSafeInteger(metrics.reposts) ||
        metrics.reposts < 0
      ) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}].metrics must have non-negative integer likes and reposts.`,
        });
      }
      const nested = item.nested;
      if (
        !isPlainObject(nested) ||
        (nested.region !== "us" &&
          nested.region !== "eu" &&
          nested.region !== "apac") ||
        !Array.isArray(nested.flags) ||
        !nested.flags.every((f) => typeof f === "boolean")
      ) {
        this.rejectedCount++;
        throw new UnprocessableEntityException({
          code: "VALIDATION_ERROR",
          message: `items[${i}].nested must have valid region and boolean[] flags.`,
        });
      }

      checksum += item.id + metrics.likes;
    }

    this.validatedCount++;
    return {
      ok: true,
      count: items.length,
      checksum,
      data: {
        requestId,
        author: {
          id: author.id,
          username: author.username,
          verified: author.verified,
        },
        items: items as ValidatedItem[],
      },
    };
  }

  getStats(): {
    validatedCount: number;
    rejectedCount: number;
    otelEnabled: boolean;
  } {
    return {
      validatedCount: this.validatedCount,
      rejectedCount: this.rejectedCount,
      otelEnabled: OTEL_ENABLED,
    };
  }
}
