import { type DynamicModule, Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { S4Module } from "./s4/s4.module";
import { S5Module } from "./s5/s5.module";
import { S7Module } from "./s7/s7.module";
import { S9Module } from "./s9/s9.module";

export type Wave1Track = "s4" | "s5" | "s7" | "s9";

@Module({})
export class AppModule {
  static register(track: Wave1Track): DynamicModule {
    const trackModule =
      track === "s4"
        ? S4Module
        : track === "s5"
          ? S5Module
          : track === "s7"
            ? S7Module
            : S9Module;

    return {
      module: AppModule,
      imports: [trackModule],
      controllers: [HealthController],
    };
  }
}
