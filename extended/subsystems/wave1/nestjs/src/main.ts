import "reflect-metadata";
import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import { AppModule, type Wave1Track } from "./app.module";

function resolveTrack(): Wave1Track {
  const raw = (process.env.WAVE1_TRACK || "").toLowerCase().trim();
  if (raw === "s4" || raw === "s5" || raw === "s7" || raw === "s9") {
    return raw;
  }
  throw new Error(`Invalid or missing WAVE1_TRACK='${raw}'. Expected s4|s5|s7|s9.`);
}

async function bootstrap(): Promise<void> {
  const track = resolveTrack();
  const logLevel = (process.env.LOG_LEVEL ?? "warning").toLowerCase();
  const quiet = logLevel === "warning" || logLevel === "warn" || logLevel === "error";

  const app = await NestFactory.create(AppModule.register(track), {
    logger: quiet ? ["error", "warn"] : ["log", "error", "warn"],
  });
  app.enableShutdownHooks();

  const httpServer = app.getHttpServer() as Server;
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  if (track === "s7") {
    httpServer.requestTimeout = 0;
    httpServer.timeout = 0;
  }

  const portRaw = Number(process.env.PORT ?? "8000");
  const port = Number.isSafeInteger(portRaw) && portRaw > 0 ? portRaw : 8000;
  await app.listen(port, "0.0.0.0");
}

void bootstrap();
