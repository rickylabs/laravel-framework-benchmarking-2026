import { api } from "encore.dev/api";
import type { HealthResponse } from "../shared/types.js";

export const up = api(
  { expose: true, method: "GET", path: "/up" },
  async (): Promise<HealthResponse> => {
    return { status: "ok" };
  },
);
