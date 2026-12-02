import type { Request, Response } from "express";
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from "@nestjs/common";
import { S7Service } from "./s7.service";

@Controller()
export class S7Controller {
  constructor(private readonly s7: S7Service) {}

  @Get("/stream")
  stream(@Req() req: Request, @Res() res: Response): void {
    this.s7.handleStream(req, res);
  }

  @Post("/publish")
  @HttpCode(HttpStatus.OK)
  publish(@Body() body: { count?: unknown; payload?: unknown }) {
    return this.s7.publish(body ?? {});
  }

  @Post("/revoke")
  @HttpCode(HttpStatus.OK)
  revoke(@Body() body: { token?: unknown }) {
    return this.s7.revoke(body?.token);
  }

  @Get("/stats")
  stats() {
    return this.s7.getStats();
  }
}
