import { Module } from "@nestjs/common";
import { S10Controller } from "./s10.controller";
import { S10Service } from "./s10.service";

@Module({
  controllers: [S10Controller],
  providers: [S10Service],
})
export class S10Module {}
