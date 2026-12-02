import type { Request, Response } from "express";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import { S8Service } from "./s8.service";

@Controller()
export class S8Controller {
  constructor(private readonly s8: S8Service) {}

  @Get("/public/ping")
  ping(): { ok: boolean } {
    return { ok: true };
  }

  @Post("/auth/issue")
  @HttpCode(HttpStatus.OK)
  issue(@Body() body: { sub?: unknown; role?: unknown }) {
    return this.s8.issueJwt(body ?? {});
  }

  @Get("/protected/chirps")
  chirps(@Req() req: Request) {
    const principal = this.s8.authenticateAndAuthorize(req, [
      "reader",
      "writer",
      "admin",
    ]);
    return {
      principal: principal.sub,
      role: principal.role,
      items: [{ id: 1, text: "Chirp 1" }],
    };
  }

  @Get("/protected/admin")
  admin(@Req() req: Request) {
    const principal = this.s8.authenticateAndAuthorize(req, ["admin"]);
    return {
      principal: principal.sub,
      role: "admin",
      ok: true,
    };
  }

  @Get("/protected/stream")
  stream(@Req() req: Request, @Res() res: Response): void {
    this.s8.handleStream(req, res);
  }

  @Post("/protected/publish")
  @HttpCode(HttpStatus.OK)
  publish(@Req() req: Request, @Body() body: { text?: unknown }) {
    return this.s8.publishEvent(req, body?.text);
  }

  @Post("/auth/revoke")
  @HttpCode(HttpStatus.OK)
  revoke(@Body() body: { token?: unknown }) {
    return this.s8.revokeToken(body?.token);
  }

  @Get("/stats")
  stats() {
    return this.s8.getStats();
  }
}
