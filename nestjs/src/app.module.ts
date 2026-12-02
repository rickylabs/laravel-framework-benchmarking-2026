import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { ChirpsModule } from "./chirps/chirps.module";
import { getTypeOrmOptions } from "./db-config";
import { HealthController } from "./health.controller";

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => getTypeOrmOptions(),
    }),
    ChirpsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
