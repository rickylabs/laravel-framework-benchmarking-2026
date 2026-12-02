import "reflect-metadata";
import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import { AppModule, type Wave2Track } from "./app.module";

function resolveTrack(): Wave2Track {
  const raw = (process.env.WAVE2_TRACK || "s2").toLowerCase().trim();
  if (raw === "s2" || raw === "s8") {
    return raw;
  }
  throw new Error(`Invalid WAVE2_TRACK='${raw}'. Expected s2|s8.`);
}

async function bootstrap(): Promise<void> {
  const track = resolveTrack();
  const logLevel = (process.env.LOG_LEVEL ?? "warning").toLowerCase();
  const quiet = logLevel === "warning" || logLevel === "warn" ||
    logLevel === "error";

  const app = await NestFactory.create(AppModule.register(track), {
    logger: quiet ? ["error", "warn"] : ["log", "error", "warn"],
  });
  app.enableShutdownHooks();

  const httpServer = app.getHttpServer() as Server;
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  if (track === "s8") {
    httpServer.requestTimeout = 0;
    httpServer.timeout = 0;
  }

  const portRaw = Number(process.env.PORT ?? "8000");
  const port = Number.isSafeInteger(portRaw) && portRaw > 0 ? portRaw : 8000;
  await app.listen(port, "0.0.0.0");
}

void bootstrap();
