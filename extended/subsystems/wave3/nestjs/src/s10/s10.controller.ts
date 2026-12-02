import type { Request } from "express";
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from "@nestjs/common";
import { S10Service } from "./s10.service";
import { withServerSpan } from "./telemetry";

@Controller()
export class S10Controller {
  constructor(private readonly s10: S10Service) {}

  @Post("/echo/validate")
  @HttpCode(HttpStatus.OK)
  echoValidate(@Body() body: unknown, @Req() req: Request) {
    return withServerSpan(
      "POST /echo/validate",
      req.headers,
      {
        "http.request.method": "POST",
        "url.path": "/echo/validate",
      },
      () => this.s10.validateAndEcho(body),
    );
  }

  @Get("/stats")
  stats() {
    return this.s10.getStats();
  }
}
