import type { Request, Response } from "express";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { resolveTraceContext, S2Service } from "./s2.service";

@Controller()
export class S2Controller {
  constructor(private readonly s2: S2Service) {}

  @Get("/internal/feed")
  internalFeed(
    @Query("authorId") authorId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.s2.authenticateBearer(req.headers.authorization);
    const id = this.s2.validateAuthorId(authorId ?? 1);
    const trace = resolveTraceContext(req.headers.traceparent);
    res.setHeader("x-trace-id", trace.traceId);
    return this.s2.internalFeed(id);
  }

  @Get("/internal/authors/:id/stats")
  internalAuthorStats(
    @Param("id") idRaw: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.s2.authenticateBearer(req.headers.authorization);
    const id = this.s2.validateAuthorId(idRaw);
    const trace = resolveTraceContext(req.headers.traceparent);
    res.setHeader("x-trace-id", trace.traceId);
    return this.s2.internalAuthorStats(id);
  }

  @Get("/internal/notifications/unread")
  internalUnread(
    @Query("authorId") authorId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.s2.authenticateBearer(req.headers.authorization);
    const id = this.s2.validateAuthorId(authorId ?? 1);
    const trace = resolveTraceContext(req.headers.traceparent);
    res.setHeader("x-trace-id", trace.traceId);
    return this.s2.internalUnread(id);
  }

  @Get("/bff/dashboard")
  async dashboard(
    @Query("authorId") authorId: string | undefined,
    @Query("bypassCache") bypassCacheParam: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const cc = String(req.headers["cache-control"] ?? "").toLowerCase();
    const bypassCache = bypassCacheParam === "1" ||
      bypassCacheParam === "true" ||
      cc.includes("no-cache");

    const { body, cacheHeader } = await this.s2.getDashboard({
      authorIdRaw: authorId ?? 1,
      bypassCache,
      authHeader: req.headers.authorization,
      traceparentHeader: req.headers.traceparent,
    });
    res.setHeader("X-Cache", cacheHeader);
    return body;
  }

  @Post("/bff/invalidate")
  @HttpCode(HttpStatus.OK)
  invalidate(
    @Body() body: { authorId?: unknown },
    @Req() req: Request,
  ) {
    return this.s2.invalidate(body?.authorId, req.headers.authorization);
  }

  @Get("/stats")
  stats() {
    return this.s2.getStats();
  }
}
