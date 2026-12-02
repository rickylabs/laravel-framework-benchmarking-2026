import { isMainThread } from "node:worker_threads";
import { HandlerResponse, middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";
import { HttpError } from "../shared/auth.js";
import { shutdownTelemetry, withServerSpan } from "../shared/telemetry.js";

export const bffMiddleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    const meta = req.requestMeta;
    const headers = meta?.type === "api-call" ? meta.headers : undefined;
    const method = meta?.type === "api-call" ? meta.method : "GET";
    const path = meta?.type === "api-call" ? meta.path : "/api/v1/feed";

    return await withServerSpan(
      `${method} ${path}`,
      headers,
      {
        "http.request.method": method,
        "url.path": path,
        "encore.service": "feed-bff",
      },
      async (span) => {
        try {
          const res = await next(req);
          res.header.set("X-Served-By", "feed-bff");
          const customStatus = req.data.status;
          if (typeof customStatus === "number") {
            res.status = customStatus;
            span.setAttribute("http.response.status_code", customStatus);
          }
          const customHeaders = req.data.headers as Record<string, string> | undefined;
          if (customHeaders) {
            for (const [k, v] of Object.entries(customHeaders)) {
              res.header.set(k, v);
            }
          }
          return res;
        } catch (err) {
          if (err instanceof HttpError) {
            span.setAttribute("http.response.status_code", err.status);
            const hr = new HandlerResponse({
              code: err.code,
              message: err.message,
            });
            hr.status = err.status;
            hr.header.set("X-Served-By", "feed-bff");
            if (err.headers) {
              for (const [k, v] of Object.entries(err.headers)) {
                hr.header.set(k, v);
              }
            }
            return hr;
          }
          throw err;
        }
      },
    );
  },
);

if (process.env.ENCORE_ROLE === "bff" && isMainThread) {
  const shutdown = () => {
    void shutdownTelemetry();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export default new Service("feed-bff", {
  middlewares: [bffMiddleware],
});
