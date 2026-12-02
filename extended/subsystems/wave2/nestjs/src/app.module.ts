import { type DynamicModule, Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { S2Module } from "./s2/s2.module";
import { S8Module } from "./s8/s8.module";

export type Wave2Track = "s2" | "s8";

@Module({})
export class AppModule {
  static register(track: Wave2Track): DynamicModule {
    return {
      module: AppModule,
      imports: [track === "s2" ? S2Module : S8Module],
      controllers: [HealthController],
    };
  }
}
