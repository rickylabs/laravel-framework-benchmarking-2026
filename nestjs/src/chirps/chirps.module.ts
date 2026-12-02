import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Author } from "../entities/author.entity";
import { Chirp } from "../entities/chirp.entity";
import { ChirpsController } from "./chirps.controller";
import { ChirpsService } from "./chirps.service";

@Module({
  imports: [TypeOrmModule.forFeature([Author, Chirp])],
  controllers: [ChirpsController],
  providers: [ChirpsService],
})
export class ChirpsModule {}
