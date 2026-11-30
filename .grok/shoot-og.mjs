import { chromium } from "playwright";
import { pathToFileURL } from "node:url";

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({
  viewport: { width: 1200, height: 630 },
  deviceScaleFactor: 2,
});
await page.goto(pathToFileURL("/workspace/.grok/og-card.html").href, { waitUntil: "load" });
await page.evaluate(() => document.fonts.ready);
await page.screenshot({
  path: "/workspace/.grok/og-raw.png",
  type: "png",
  clip: { x: 0, y: 0, width: 1200, height: 630 },
});

const icon = await browser.newPage({
  viewport: { width: 64, height: 64 },
  deviceScaleFactor: 1,
});
await icon.goto(pathToFileURL("/workspace/public/favicon.svg").href, { waitUntil: "load" });
await icon.screenshot({
  path: "/workspace/.grok/favicon-64.png",
  type: "png",
  clip: { x: 0, y: 0, width: 64, height: 64 },
});

const tiny = await browser.newPage({
  viewport: { width: 16, height: 16 },
  deviceScaleFactor: 4,
});
await tiny.goto(pathToFileURL("/workspace/public/favicon.svg").href, { waitUntil: "load" });
await tiny.screenshot({
  path: "/workspace/.grok/favicon-16.png",
  type: "png",
  clip: { x: 0, y: 0, width: 16, height: 16 },
});

await browser.close();
console.log("shot");
