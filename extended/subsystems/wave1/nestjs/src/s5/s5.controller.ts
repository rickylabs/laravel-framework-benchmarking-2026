import { Body, Controller, Get, HttpCode, HttpStatus, Post } from "@nestjs/common";
import { S5Service } from "./s5.service";

@Controller()
export class S5Controller {
  constructor(private readonly s5: S5Service) {}

  @Post("/jobs/cpu")
  @HttpCode(HttpStatus.OK)
  runCpu(@Body() body: { iterations?: unknown }) {
    return this.s5.runCpu(body?.iterations);
  }

  @Post("/jobs/io")
  @HttpCode(HttpStatus.OK)
  runIo(@Body() body: { delayMs?: unknown }) {
    return this.s5.runIo(body?.delayMs);
  }

  @Get("/stats")
  stats() {
    return this.s5.getStats();
  }
}
