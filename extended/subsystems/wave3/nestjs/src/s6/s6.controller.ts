import type { Request, Response } from "express";
import type { RawBodyRequest } from "@nestjs/common";
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from "@nestjs/common";
import { S6Service } from "./s6.service";

@Controller()
export class S6Controller {
  constructor(private readonly s6: S6Service) {}

  @Post("/webhooks/ingest")
  async ingest(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ): Promise<void> {
    const out = await this.s6.ingestWebhook(req);
    res.status(out.httpStatus).json(out.body);
  }

  @Post("/watchers/burst")
  @HttpCode(HttpStatus.OK)
  burst(@Body() body: { files?: unknown; mutations?: unknown }) {
    return this.s6.triggerWatcherBurst(body ?? {});
  }

  @Get("/watchers/stats")
  watcherStats() {
    return this.s6.getWatcherStats();
  }

  @Get("/cron/stats")
  cronStats() {
    return this.s6.getCronStats();
  }
}
