import { Body, Controller, Get, HttpCode, HttpStatus, Post } from "@nestjs/common";
import { S4Service, type S4DlqItem, type S4StatsResponse } from "./s4.service";

@Controller()
export class S4Controller {
  constructor(private readonly s4: S4Service) {}

  @Post("/enqueue")
  @HttpCode(HttpStatus.ACCEPTED)
  enqueue(
    @Body() body: { payload?: unknown; workMs?: unknown; poison?: unknown },
  ): Promise<{ messageId: string }> {
    return this.s4.enqueue(body ?? {});
  }

  @Get("/stats")
  stats(): Promise<S4StatsResponse> {
    return this.s4.getStats();
  }

  @Get("/dlq")
  dlq(): Promise<{ items: S4DlqItem[] }> {
    return this.s4.getDlq();
  }
}
