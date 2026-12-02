import type { Response } from "express";
import { Body, Controller, Get, Param, Post, Res } from "@nestjs/common";
import { S3Service } from "./s3.service";

@Controller()
export class S3Controller {
  constructor(private readonly s3: S3Service) {}

  @Post("/sagas/publish")
  async publish(
    @Body()
    body: {
      chirpId?: unknown;
      failStep3?: unknown;
      delayMs?: unknown;
      async?: unknown;
    },
    @Res() res: Response,
  ): Promise<void> {
    const out = await this.s3.publishSaga(body ?? {});
    res.status(out.httpStatus).json(out.body);
  }

  @Get("/sagas/:id")
  getSaga(@Param("id") id: string) {
    return this.s3.getSaga(id);
  }

  @Get("/stats")
  stats() {
    return this.s3.getStats();
  }
}
