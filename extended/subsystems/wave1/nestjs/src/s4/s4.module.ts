import { Module } from "@nestjs/common";
import { S4Controller } from "./s4.controller";
import { S4Service } from "./s4.service";

@Module({
  controllers: [S4Controller],
  providers: [S4Service],
})
export class S4Module {}
