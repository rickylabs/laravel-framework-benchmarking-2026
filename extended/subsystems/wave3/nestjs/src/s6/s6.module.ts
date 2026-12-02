import { Module } from "@nestjs/common";
import { S6Controller } from "./s6.controller";
import { S6Service } from "./s6.service";

@Module({
  controllers: [S6Controller],
  providers: [S6Service],
})
export class S6Module {}
