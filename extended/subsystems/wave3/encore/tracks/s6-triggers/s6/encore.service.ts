import { HandlerResponse, middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";

export const s6Middleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    try {
      return await next(req);
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && "code" in err) {
        const e = err as { status: number; code: string; message?: string };
        const hr = new HandlerResponse({
          code: e.code,
          message: e.message ?? "Error",
        });
        hr.status = e.status;
        return hr;
      }
      throw err;
    }
  },
);

export default new Service("s6", {
  middlewares: [s6Middleware],
});
