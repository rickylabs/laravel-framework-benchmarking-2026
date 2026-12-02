import { Module } from "@nestjs/common";
import { S5Controller } from "./s5.controller";
import { S5Service } from "./s5.service";

@Module({
  controllers: [S5Controller],
  providers: [S5Service],
})
export class S5Module {}
