import { Module } from "@nestjs/common";
import { S8Controller } from "./s8.controller";
import { S8Service } from "./s8.service";

@Module({
  controllers: [S8Controller],
  providers: [S8Service],
})
export class S8Module {}
