import { Controller, Get, Param, ParseIntPipe, Query } from "@nestjs/common";
import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";
import { ChirpsService, MAX_PAGE, type ChirpDto, type ChirpPageDto } from "./chirps.service";

export class ListChirpsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number;
}

@Controller("api/v1/chirps")
export class ChirpsController {
  constructor(private readonly chirpsService: ChirpsService) {}

  @Get()
  list(@Query() query: ListChirpsQueryDto): Promise<ChirpPageDto> {
    return this.chirpsService.list(query.page ?? 1);
  }

  @Get(":id")
  show(@Param("id", ParseIntPipe) id: number): Promise<ChirpDto> {
    return this.chirpsService.findOne(id);
  }
}
