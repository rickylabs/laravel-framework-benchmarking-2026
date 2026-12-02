import { HandlerResponse, middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";
import { assertRole, authenticateBearer, HttpError, type Role } from "../shared/auth.js";
import { withServerSpan } from "../shared/telemetry.js";
import { isTokenRevoked } from "./db.js";

export const chirpsMiddleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    const meta = req.requestMeta;
    const headers = meta?.type === "api-call" ? meta.headers : undefined;
    const method = meta?.type === "api-call" ? meta.method : "RPC";
    const path = meta?.type === "api-call" ? meta.path : "unknown";
    const tags = meta?.type === "api-call" ? meta.api.tags : [];

    return await withServerSpan(
      `${method} ${path}`,
      headers,
      {
        "http.request.method": method,
        "url.path": path,
        "encore.service": "chirps",
      },
      async (span) => {
        try {
          let requiredRoles: Role[] | null = null;
          if (tags.includes("auth:admin")) {
            requiredRoles = ["admin"];
          } else if (tags.includes("auth:writer")) {
            requiredRoles = ["writer", "admin"];
          } else if (tags.includes("auth:any")) {
            requiredRoles = ["reader", "writer", "admin"];
          }

          if (requiredRoles) {
            const identity = await authenticateBearer(
              headers?.["authorization"],
              isTokenRevoked,
            );
            assertRole(identity, requiredRoles);
            req.data.auth = identity;
          }

          const res = await next(req);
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

export default new Service("chirps", {
  middlewares: [chirpsMiddleware],
});
