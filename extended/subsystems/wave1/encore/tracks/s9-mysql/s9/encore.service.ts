import { middleware } from "encore.dev/api";
import { Service } from "encore.dev/service";

export const s9MysqlMiddleware = middleware(
  { target: { isRaw: false } },
  async (req, next) => {
    const meta = req.requestMeta;
    const tags = meta?.type === "api-call" ? meta.api.tags : [];
    const res = await next(req);
    if (tags.includes("status:201")) {
      res.status = 201;
    }
    return res;
  },
);

export default new Service("s9", {
  middlewares: [s9MysqlMiddleware],
});
