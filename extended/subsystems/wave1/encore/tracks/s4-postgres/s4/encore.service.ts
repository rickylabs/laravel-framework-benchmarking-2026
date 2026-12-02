import { middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";

export const s4Middleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    const meta = req.requestMeta;
    const tags = meta?.type === "api-call" ? meta.api.tags : [];
    const res = await next(req);
    if (tags.includes("status:202")) {
      res.status = 202;
    }
    return res;
  },
);

export default new Service("s4", {
  middlewares: [s4Middleware],
});
