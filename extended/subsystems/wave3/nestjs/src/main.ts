import "reflect-metadata";
import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule, type Wave3Track } from "./app.module";

function resolveTrack(): Wave3Track {
  const raw = (process.env.WAVE3_TRACK || "s10").toLowerCase().trim();
  if (raw === "s3" || raw === "s6" || raw === "s10") {
    return raw;
  }
  throw new Error(`Invalid WAVE3_TRACK='${raw}'. Expected s3|s6|s10.`);
}

async function bootstrap(): Promise<void> {
  const track = resolveTrack();
  const logLevel = (process.env.LOG_LEVEL ?? "warning").toLowerCase();
  const quiet = logLevel === "warning" || logLevel === "warn" || logLevel === "error";

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(track),
    {
      rawBody: true,
      logger: quiet ? ["error", "warn"] : ["log", "error", "warn"],
    },
  );
  app.useBodyParser("json", { limit: "2mb" });
  app.enableShutdownHooks();

  const httpServer = app.getHttpServer() as Server;
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  const portRaw = Number(process.env.PORT ?? "8000");
  const port = Number.isSafeInteger(portRaw) && portRaw > 0 ? portRaw : 8000;
  await app.listen(port, "0.0.0.0");
}

void bootstrap();
