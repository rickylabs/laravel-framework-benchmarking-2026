import { Module } from "@nestjs/common";
import { S2Controller } from "./s2.controller";
import { S2Service } from "./s2.service";

@Module({
  controllers: [S2Controller],
  providers: [S2Service],
})
export class S2Module {}
