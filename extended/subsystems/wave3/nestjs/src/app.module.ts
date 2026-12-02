import { type DynamicModule, Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { S3Module } from "./s3/s3.module";
import { S6Module } from "./s6/s6.module";
import { S10Module } from "./s10/s10.module";

export type Wave3Track = "s3" | "s6" | "s10";

@Module({})
export class AppModule {
  static register(track: Wave3Track): DynamicModule {
    const trackModule =
      track === "s3" ? S3Module : track === "s6" ? S6Module : S10Module;

    return {
      module: AppModule,
      imports: [trackModule],
      controllers: [HealthController],
    };
  }
}
