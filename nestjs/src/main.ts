import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap(): Promise<void> {
  const logLevel = (process.env.LOG_LEVEL ?? "warning").toLowerCase();
  const quiet = logLevel === "warning" || logLevel === "warn" || logLevel === "error";
  const app = await NestFactory.create(AppModule, {
    logger: quiet ? ["error", "warn"] : ["log", "error", "warn"],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
    }),
  );
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? "8000");
  await app.listen(Number.isSafeInteger(port) && port > 0 ? port : 8000, "0.0.0.0");
}

void bootstrap();
