import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { launchChromium, parseArgs, sleep } from "./chrome-util.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetUrl = args.url;
  if (!targetUrl) {
    console.error(
      "Usage: render-screenshots.mjs --url <http://...> [--out-dir /out] [--widths 1440,390] [--wait-selector css] [--wait-ms 300] [--full-page true]",
    );
    process.exit(2);
  }
  const outDir = args["out-dir"] || "/out";
  const widths = (args.widths || "1440,390")
    .split(",")
    .map((x) => Number.parseInt(x.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  const waitSelector = args["wait-selector"] || "";
  const waitMs = Math.max(0, Number.parseInt(args["wait-ms"] || "300", 10));
  const fullPage = args["full-page"] !== "false";

  fs.mkdirSync(outDir, { recursive: true });
  const chrome = await launchChromium(9225);
  let browser;
  try {
    browser = await chromium.connectOverCDP(chrome.wsUrl);
    const screenshots = [];
    const errors = [];

    for (const width of widths) {
      const height = width <= 500 ? 844 : 900;
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      page.on(
        "pageerror",
        (err) => errors.push(`pageerror(${width}): ${err.message}`),
      );
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          errors.push(`console.error(${width}): ${msg.text()}`);
        }
      });

      await page.goto(targetUrl, { waitUntil: "load", timeout: 30_000 });
      if (waitSelector) {
        await page.waitForSelector(waitSelector, { timeout: 10_000 });
      }
      if (waitMs > 0) await sleep(waitMs);

      const fileName = width === 1440
        ? "desktop.png"
        : width === 390
        ? "mobile.png"
        : `viewport-${width}.png`;
      const outPath = path.join(outDir, fileName);
      await page.screenshot({ path: outPath, fullPage });

      const metrics = await page.evaluate(() => ({
        title: document.title,
        domNodes: document.querySelectorAll("*").length,
        scrollHeight: document.documentElement.scrollHeight,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        horizontalOverflow: document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      }));
      screenshots.push({ width, height, file: fileName, ...metrics });
      await context.close();
    }

    const report = { url: targetUrl, screenshots, errors };
    fs.writeFileSync(
      path.join(outDir, "render-report.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    if (args["fail-on-error"] === "true" && errors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await chrome.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
