#!/usr/bin/env node
// Renders docs/listing/banners.html to the five store listing images.
// Usage: node scripts/render_banners.cjs [banner-id ...]
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const WIDTH = 1800;
const HEIGHT = 600;
const listing = path.resolve(__dirname, "..", "docs", "listing");
const wanted = process.argv.slice(2);

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
    });
    const missing = [];
    page.on("requestfailed", (request) => missing.push(request.url()));
    await page.goto(pathToFileURL(path.join(listing, "banners.html")).href, { waitUntil: "load" });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images, (image) => image.decode()));
    });
    if (missing.length) throw new Error(`Missing files:\n${missing.join("\n")}`);

    for (const banner of await page.locator(".banner").all()) {
      const id = await banner.getAttribute("id");
      if (wanted.length && !wanted.includes(id)) continue;
      const box = await banner.boundingBox();
      if (box.width !== WIDTH || box.height !== HEIGHT) {
        throw new Error(`${id} is ${box.width}x${box.height}, expected ${WIDTH}x${HEIGHT}`);
      }
      const file = path.join(listing, `${id}.png`);
      await banner.screenshot({ path: file });
      console.log(`${path.relative(process.cwd(), file)}  ${Math.round(fs.statSync(file).size / 1024)} KB`);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
