// Chromium 裸启动探针：回答"沙箱外 Chromium 能不能起"
import { chromium } from "playwright-core";

try {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent("<h1>ok</h1>");
  console.log("OK: chromium started, title=", await page.title());
  await browser.close();
  process.exit(0);
} catch (e) {
  console.log("FAIL:", String(e).slice(0, 400));
  process.exit(1);
}
