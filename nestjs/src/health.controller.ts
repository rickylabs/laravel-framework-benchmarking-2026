import { Controller, Get } from "@nestjs/common";

@Controller("up")
export class HealthController {
  @Get()
  up(): { status: string } {
    return { status: "ok" };
  }
}
