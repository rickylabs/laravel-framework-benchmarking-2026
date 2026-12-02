import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import lighthouse from "lighthouse";
import { chromium } from "playwright-core";
import { launchChromium, parseArgs, sleep } from "./chrome-util.mjs";

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Number(sorted[mid].toFixed(2));
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2));
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Number(sorted[lo].toFixed(2));
  const v = sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  return Number(v.toFixed(2));
}

async function runPlaywrightChecks(targetUrl, sseTrials, screenshotDir) {
  const chrome = await launchChromium(9222);
  let browser;
  try {
    browser = await chromium.connectOverCDP(chrome.wsUrl);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    const jsAssets = new Map();
    const pendingBodies = [];
    let eventsConnected = false;

    page.on("response", (res) => {
      const resUrl = res.url();
      const type = res.request().resourceType();
      if (resUrl.endsWith("/events") || resUrl.includes("/events?")) {
        if (res.status() === 200) eventsConnected = true;
        return;
      }
      if (type === "script" || /\.m?js(\?|$)/i.test(resUrl)) {
        if (!jsAssets.has(resUrl)) {
          pendingBodies.push(
            res.body().then((buf) => {
              jsAssets.set(resUrl, {
                rawBytes: buf.byteLength,
                gzipBytes: zlib.gzipSync(buf).byteLength,
              });
            }).catch(() => {}),
          );
        }
      }
    });

    const navT0 = Date.now();
    await page.goto(targetUrl, { waitUntil: "load", timeout: 25_000 });
    await page.waitForSelector('[data-testid="filter-input"]', {
      timeout: 10_000,
    });
    await page.waitForSelector('[data-testid="visible-count"]', {
      timeout: 10_000,
    });
    await page.waitForSelector('[data-testid="live-feed"]', {
      state: "attached",
      timeout: 10_000,
    });

    const domCheck = await page.evaluate(() => {
      const html = document.documentElement;
      const h1 = document.querySelector("h1");
      const main = document.querySelector("main");
      const header = document.querySelector("header");
      const metaDesc = document.querySelector('meta[name="description"]');
      const items =
        document.querySelectorAll('[data-testid="chirp-item"]').length;
      const domNodeCount = document.querySelectorAll("*").length;
      const rawCountText =
        document.querySelector('[data-testid="visible-count"]')?.textContent ??
          "";
      return {
        lang: html.getAttribute("lang") || "",
        hasTitle: Boolean(document.title?.trim()),
        hasDescription: Boolean(metaDesc?.getAttribute("content")?.trim()),
        hasMain: Boolean(main),
        hasHeader: Boolean(header),
        hasH1: Boolean(h1?.textContent?.trim()),
        chirpItems: items,
        domNodeCount,
        rawCountText,
      };
    });

    const parseIntText = (txt) => {
      const m = String(txt).match(/\d+/);
      return m ? Number.parseInt(m[0], 10) : -1;
    };

    const initialCount = parseIntText(domCheck.rawCountText);

    // Measure true client-side hydration latency by testing interactive filter
    const filterDeadline = Date.now() + 10_000;
    let filteredCount = initialCount;
    let hydrationMs = 0;
    const filterInput = page.locator('[data-testid="filter-input"]');
    while (Date.now() < filterDeadline) {
      await filterInput.fill("");
      await filterInput.fill("author1");
      await sleep(25);
      const txt = await page.locator('[data-testid="visible-count"]')
        .textContent();
      const c = parseIntText(txt);
      if (c > 0 && c < initialCount) {
        filteredCount = c;
        hydrationMs = Number((Date.now() - navT0).toFixed(2));
        break;
      }
    }
    if (hydrationMs === 0) {
      throw new Error(
        `Interactive filter did not update visible-count (< ${initialCount}) within 10s (got ${filteredCount})`,
      );
    }

    // Clear filter and verify count returns cleanly
    await filterInput.fill("");
    let clearedCount = -1;
    const clearDeadline = Date.now() + 3000;
    while (Date.now() < clearDeadline) {
      const txt = await page.locator('[data-testid="visible-count"]')
        .textContent();
      clearedCount = parseIntText(txt);
      if (clearedCount === initialCount) break;
      await sleep(25);
    }
    if (clearedCount !== initialCount) {
      throw new Error(
        `Clearing filter expected count ${initialCount}, got ${clearedCount}`,
      );
    }

    // Wait briefly for JS responses & EventSource(/events) readiness
    await Promise.allSettled(pendingBodies);
    const sseWaitDeadline = Date.now() + 5000;
    while (!eventsConnected && Date.now() < sseWaitDeadline) {
      await sleep(50);
    }
    // Give browser EventSource listener one short tick after 200 header
    await sleep(150);

    // Live SSE push-to-DOM latency trials
    const sseLatencies = [];
    const publishUrl = new URL("/publish", targetUrl).toString();
    for (let i = 0; i < sseTrials; i++) {
      const marker = `sse-live-${Date.now()}-${i}`;
      const t0 = performance.now();
      const pRes = await fetch(publishUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: marker, author: "bench" }),
      });
      if (!pRes.ok) {
        throw new Error(`POST /publish failed: ${pRes.status}`);
      }
      await page.waitForFunction(
        (m) =>
          Boolean(
            document.querySelector('[data-testid="live-feed"]')?.textContent
              ?.includes(m),
          ),
        marker,
        { timeout: 5000 },
      );
      sseLatencies.push(performance.now() - t0);
    }

    // Screenshots at 1440x900 and 390x844
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({
        path: path.join(screenshotDir, "desktop.png"),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(150);
      await page.screenshot({
        path: path.join(screenshotDir, "mobile.png"),
        fullPage: true,
      });
    }

    let rawBytes = 0;
    let gzipBytes = 0;
    for (const a of jsAssets.values()) {
      rawBytes += a.rawBytes;
      gzipBytes += a.gzipBytes;
    }

    await context.close();
    return {
      domCheck: {
        ...domCheck,
        initialCount,
        filteredCount,
        clearedCount,
        filterPassed: initialCount === 50 && filteredCount > 0 &&
          filteredCount < 50 &&
          clearedCount === 50,
      },
      domNodeCount: domCheck.domNodeCount,
      clientJsRawKB: Number((rawBytes / 1024).toFixed(2)),
      clientJsGzipKB: Number((gzipBytes / 1024).toFixed(2)),
      jsBundleCount: jsAssets.size,
      hydrationMs,
      liveSse: {
        trials: sseTrials,
        eventsConnected,
        p50Ms: percentile(sseLatencies, 50),
        p99Ms: percentile(sseLatencies, 99),
        maxMs: percentile(sseLatencies, 100),
      },
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await chrome.close();
  }
}

function buildLighthouseConfig() {
  return {
    extends: "lighthouse:default",
    settings: {
      formFactor: "desktop",
      throttlingMethod: "simulate",
      throttling: {
        rttMs: 40,
        throughputKbps: 10240,
        cpuSlowdownMultiplier: 1,
      },
      screenEmulation: {
        mobile: false,
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        disabled: false,
      },
      maxWaitForFcp: 15_000,
      maxWaitForLoad: 25_000,
      onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
    },
  };
}

function extractLighthouseTrial(lhr) {
  const score = (cat) =>
    Number(((lhr.categories?.[cat]?.score ?? 0) * 100).toFixed(1));
  const auditNum = (id) =>
    Number((lhr.audits?.[id]?.numericValue ?? 0).toFixed(2));
  return {
    performance: score("performance"),
    accessibility: score("accessibility"),
    bestPractices: score("best-practices"),
    seo: score("seo"),
    fcpMs: auditNum("first-contentful-paint"),
    lcpMs: auditNum("largest-contentful-paint"),
    tbtMs: auditNum("total-blocking-time"),
    cls: Number(
      (lhr.audits?.["cumulative-layout-shift"]?.numericValue ?? 0).toFixed(4),
    ),
  };
}

function summarizeLighthouseTrials(trials) {
  return {
    runs: trials.length,
    performance: median(trials.map((t) => t.performance)),
    accessibility: median(trials.map((t) => t.accessibility)),
    bestPractices: median(trials.map((t) => t.bestPractices)),
    seo: median(trials.map((t) => t.seo)),
    fcpMs: median(trials.map((t) => t.fcpMs)),
    lcpMs: median(trials.map((t) => t.lcpMs)),
    tbtMs: median(trials.map((t) => t.tbtMs)),
    cls: median(trials.map((t) => t.cls)),
    trials,
  };
}

async function runLighthouseBatch(targetUrl, runs, warm) {
  const chrome = await launchChromium(warm ? 9224 : 9223);
  try {
    if (warm) {
      const browser = await chromium.connectOverCDP(chrome.wsUrl);
      try {
        const ctx = await browser.newContext({
          viewport: { width: 1440, height: 900 },
        });
        const page = await ctx.newPage();
        await page.goto(targetUrl, { waitUntil: "load", timeout: 25_000 });
        await sleep(300);
        await page.close();
        await ctx.close();
      } finally {
        await browser.close().catch(() => {});
      }
    }

    const config = buildLighthouseConfig();
    const trials = [];
    for (let i = 0; i < runs; i++) {
      const result = await lighthouse(
        targetUrl,
        {
          port: chrome.port,
          output: "json",
          logLevel: "error",
          disableStorageReset: warm,
        },
        config,
      );
      if (!result?.lhr) {
        throw new Error(
          `Lighthouse returned empty LHR on warm=${warm} trial=${i + 1}`,
        );
      }
      trials.push(extractLighthouseTrial(result.lhr));
    }
    return summarizeLighthouseTrials(trials);
  } finally {
    await chrome.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetUrl = args.url;
  if (!targetUrl) {
    console.error(
      "Usage: run-audit.mjs --url <http://app:8000> [--runs 5] [--out /out/audit.json]",
    );
    process.exit(2);
  }
  const runs = Math.max(1, Number.parseInt(args.runs || "5", 10));
  const sseTrials = Math.max(1, Number.parseInt(args["sse-trials"] || "5", 10));
  const outPath = args.out || "";
  const screenshotDir = args["screenshot-dir"] || "";
  const lighthouseOnly = args["lighthouse-only"] === "true";

  const playwright = lighthouseOnly ? null : await runPlaywrightChecks(
    targetUrl,
    sseTrials,
    screenshotDir,
  );
  const cold = await runLighthouseBatch(targetUrl, runs, false);
  const warm = await runLighthouseBatch(targetUrl, runs, true);

  const report = {
    url: targetUrl,
    runs,
    playwright,
    lighthouse: { cold, warm },
  };
  const json = JSON.stringify(report, null, 2) + "\n";
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json);
  }
  process.stdout.write(json);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
