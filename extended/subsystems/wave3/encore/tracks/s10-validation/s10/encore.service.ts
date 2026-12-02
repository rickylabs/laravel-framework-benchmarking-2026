import { HandlerResponse, middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const s10Middleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    try {
      return await next(req);
    } catch (err) {
      if (err instanceof HttpError) {
        const hr = new HandlerResponse({
          code: err.code,
          message: err.message,
        });
        hr.status = err.status;
        return hr;
      }
      throw err;
    }
  },
);

export default new Service("s10", {
  middlewares: [s10Middleware],
});
