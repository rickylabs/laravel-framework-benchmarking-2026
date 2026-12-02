import http from "k6/http";
import { check } from "k6";
import { Counter, Rate } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "http://proxy:8080").replace(/\/+$/, "");
const TARGET_RPS = Math.max(1, Number(__ENV.TARGET_RPS || "100"));
const DURATION = __ENV.DURATION || "10m";
const READER_TOKEN = __ENV.READER_TOKEN || "tok-reader";
const WRITER_TOKEN = __ENV.WRITER_TOKEN || "tok-writer";
const WRITER2_TOKEN = __ENV.WRITER2_TOKEN || "tok-writer-2";
const RUN_ID = __ENV.RUN_ID || String(Date.now());
const SEED_COUNT = Math.max(1, Number(__ENV.SEED_COUNT || "200"));
const PRE_ALLOCATED_VUS = Math.max(
  1,
  Number(
    __ENV.PRE_ALLOCATED_VUS ||
      Math.min(2000, Math.max(20, Math.ceil(TARGET_RPS * 0.2))),
  ),
);
const MAX_VUS = Math.max(
  PRE_ALLOCATED_VUS,
  Number(
    __ENV.MAX_VUS || Math.min(4000, Math.max(100, Math.ceil(TARGET_RPS * 1.0))),
  ),
);

export const unexpectedErrors = new Counter("unexpected_errors");
export const unexpectedErrorRate = new Rate("unexpected_error_rate");
export const cacheHits = new Counter("cache_hits");
export const cacheMisses = new Counter("cache_misses");

export const options = {
  discardResponseBodies: true,
  scenarios: {
    mixed_slo: {
      executor: "constant-arrival-rate",
      rate: TARGET_RPS,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_ALLOCATED_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    http_req_duration: ["p(99)<100"],
    unexpected_error_rate: ["rate<0.001"],
  },
};

function getHeader(headers, name) {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      return String(headers[key] ?? "");
    }
  }
  return "";
}

function recordCacheHeader(res) {
  const xCache = getHeader(res.headers, "X-Cache").trim().toLowerCase();
  if (xCache === "hit") {
    cacheHits.add(1);
  } else if (xCache === "miss") {
    cacheMisses.add(1);
  }
}

export default function () {
  const r = Math.random();
  let ok = false;

  if (r < 0.60) {
    const page = 1 + ((__VU + __ITER) % 2);
    const res = http.get(`${BASE_URL}/api/v1/feed?page=${page}`, {
      headers: {
        "Accept-Encoding": "gzip",
      },
      tags: { op: "feed_get" },
    });
    recordCacheHeader(res);
    ok = check(res, {
      "feed_get 200": (x) => x.status === 200,
      "feed_get bff header": (x) =>
        getHeader(x.headers, "X-Served-By").toLowerCase() === "feed-bff",
      "feed_get gzip": (x) =>
        getHeader(x.headers, "Content-Encoding").toLowerCase().includes("gzip"),
    });
  } else if (r < 0.75) {
    const id = 1 + Math.floor(Math.random() * SEED_COUNT);
    const res = http.get(`${BASE_URL}/api/v1/chirps/${id}`, {
      headers: {
        "Accept-Encoding": "gzip",
      },
      tags: { op: "chirp_get" },
    });
    recordCacheHeader(res);
    ok = check(res, {
      "chirp_get 200": (x) => x.status === 200,
    });
  } else if (r < 0.90) {
    const writerToken = (__VU + __ITER) % 2 === 0
      ? WRITER_TOKEN
      : WRITER2_TOKEN;
    const authorId = 1 + ((__VU + __ITER) % 10);
    const idemKey = `slo-${RUN_ID}-${__VU}-${__ITER}`;
    const res = http.post(
      `${BASE_URL}/api/v1/feed/chirps`,
      JSON.stringify({
        text: `SLO enterprise chirp vu=${__VU} iter=${__ITER}`,
        authorId,
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Accept-Encoding": "gzip",
          "Authorization": `Bearer ${writerToken}`,
          "Idempotency-Key": idemKey,
        },
        tags: { op: "feed_post" },
      },
    );
    ok = check(res, {
      "feed_post 201": (x) => x.status === 201,
      "feed_post bff header": (x) =>
        getHeader(x.headers, "X-Served-By").toLowerCase() === "feed-bff",
    });
  } else {
    const probeSlot = (__VU + __ITER) % 3;
    if (probeSlot === 0) {
      const res = http.post(
        `${BASE_URL}/api/v1/feed/chirps`,
        JSON.stringify({ text: "unauthorized probe", authorId: 1 }),
        {
          headers: {
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
          },
          tags: { op: "probe_401" },
        },
      );
      ok = check(res, {
        "probe 401": (x) => x.status === 401,
      });
    } else if (probeSlot === 1) {
      const res = http.post(
        `${BASE_URL}/api/v1/feed/chirps`,
        JSON.stringify({ text: "forbidden reader probe", authorId: 1 }),
        {
          headers: {
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            "Authorization": `Bearer ${READER_TOKEN}`,
          },
          tags: { op: "probe_403" },
        },
      );
      ok = check(res, {
        "probe 403": (x) => x.status === 403,
      });
    } else {
      const idemKey = `slo-val-${RUN_ID}-${__VU}-${__ITER}`;
      const res = http.post(
        `${BASE_URL}/api/v1/feed/chirps`,
        JSON.stringify({ text: "   ", authorId: 1 }),
        {
          headers: {
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            "Authorization": `Bearer ${WRITER_TOKEN}`,
            "Idempotency-Key": idemKey,
          },
          tags: { op: "probe_422" },
        },
      );
      ok = check(res, {
        "probe 422": (x) => x.status === 422 || x.status === 400,
      });
    }
  }

  unexpectedErrorRate.add(!ok);
  if (!ok) {
    unexpectedErrors.add(1);
  }
}
