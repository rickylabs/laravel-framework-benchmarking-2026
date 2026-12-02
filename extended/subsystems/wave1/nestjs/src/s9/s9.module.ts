import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { getS9TypeOrmOptions } from "./db-config";
import { Author } from "./entities/author.entity";
import { Chirp } from "./entities/chirp.entity";
import { S9Controller } from "./s9.controller";
import { S9Service } from "./s9.service";

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => getS9TypeOrmOptions(),
    }),
    TypeOrmModule.forFeature([Author, Chirp]),
  ],
  controllers: [S9Controller],
  providers: [S9Service],
})
export class S9Module {}
