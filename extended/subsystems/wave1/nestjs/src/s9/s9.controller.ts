import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { S9Service, type S9ChirpDto } from "./s9.service";

@Controller("orm")
export class S9Controller {
  constructor(private readonly s9: S9Service) {}

  @Get("pk/:id")
  pk(@Param("id") id: string): Promise<S9ChirpDto> {
    return this.s9.getByPk(id);
  }

  @Get("page")
  page(@Query("page") page?: string) {
    return this.s9.getPage(page);
  }

  @Post("bulk")
  @HttpCode(HttpStatus.CREATED)
  bulk(@Body() body: { count?: unknown }) {
    return this.s9.bulkInsert(body?.count);
  }

  @Get("jsonb")
  jsonb(
    @Query("category") category?: string,
    @Query("minPriority") minPriority?: string,
  ) {
    return this.s9.queryJsonb(category, minPriority);
  }

  @Post("lock/:id")
  @HttpCode(HttpStatus.OK)
  lock(@Param("id") id: string) {
    return this.s9.incrementWithLock(id);
  }
}
