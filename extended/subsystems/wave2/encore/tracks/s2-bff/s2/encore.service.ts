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

export const s2Middleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    try {
      const res = await next(req);
      const customStatus = req.data.status;
      if (typeof customStatus === "number") {
        res.status = customStatus;
      }
      const customHeaders = req.data.headers as
        | Record<string, string>
        | undefined;
      if (customHeaders) {
        for (const [k, v] of Object.entries(customHeaders)) {
          res.header.set(k, v);
        }
      }
      return res;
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

export default new Service("s2", {
  middlewares: [s2Middleware],
});
