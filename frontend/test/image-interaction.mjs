import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

/**
 * 图片交互契约（Task 0007 · P1–P3）——五件缺一条都不算达成：
 *
 *  ① **加载态**：图片请求没回来时有骨架（不空白、不塌陷），回来后骨架消失、图出现；
 *  ② **重试**：失败给文案 + 「重新加载」，点击后**这一次**请求换 URL（`retry=N`）并且成功后恢复；
 *  ③ **双指缩放**：真触摸事件（CDP `Input.dispatchTouchEvent`）捏合 → zoom 跟着距离变、钳在 1–4，
 *     与按钮/双击共用同一份 zoom 状态；没放大时 `touch-action: pan-y`（不抢页面滚动）；
 *  ④ **保存**：工具条有「保存」，点击真的产生一次下载，文件名可读；
 *  ⑤ **不溢出**：320/360/390 三档图片区域不横向溢出。
 *
 * ## 为什么用 CDP 触摸而不是 `page.touchscreen`
 *
 * Playwright 的 `touchscreen` 只能单点 `tap`。双指必须两个触点同时存在，
 * 所以走 CDP 的 `Input.dispatchTouchEvent`（`touchStart` 带两个 `touchPoints`）——
 * 它是**真触摸输入**，Chromium 会据此合成 pointer 事件，测的是产品代码里的
 * `pointerdown/pointermove`，不是我们手搓的合成事件。
 *
 * ## 为什么自己造 PNG
 *
 * 断言里有几何（骨架要撑开、图不能溢出），`1×1` 占位图在 `object-contain` 下宽高都测不到。
 * 这里现生成一张真实尺寸的 PNG（只在测试进程内，不入库）。
 *
 * 运行：`APP_URL=http://localhost:5174 node frontend/test/image-interaction.mjs`
 */
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (buf) => {
  let c = 0xFFFFFFFF;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function pngBase64(width, height, rgb = [80, 120, 200]) {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3)]);
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const APP = process.env.APP_URL ?? "http://localhost:5173";
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};

const AGENT = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "s1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };
const ROW = {
  sessionId: "s1", title: { raw: "S", display: "S" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
};
const ATTACHMENT_PATH = "/api/attachment";
const IMAGE_URL = `${ATTACHMENT_PATH}?path=%2Ftmp%2Fshot-1.png`;

const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

/** 一页消息：用户图 1 张 + 这一轮的 4 张工具图（正好一行）。 */
function messagesOf() {
  return [
    {
      id: "u1", role: "user", text: "看图", at: 1,
      blocks: [
        { type: "text", text: "看图" },
        { type: "image", url: IMAGE_URL, mimeType: "image/png" },
      ],
    },
    {
      id: "a1", role: "assistant", text: "看这几张。", at: 2, stopReason: "end",
      blocks: [
        {
          type: "toolCall", id: "c1", name: "read", arguments: { path: "/tmp/s0.png" }, result: "ok",
          // 4 张**不同** URL：同一 URL 会被 `planToolImages` 去重成一张（api 2.7），
          // 那样"4 张一行"与"不溢出"就测不到了
          images: Array.from({ length: 4 }, (_, index) => ({
            url: `${ATTACHMENT_PATH}?path=%2Ftmp%2Fshot-${index + 2}.png`, mimeType: "image/png",
          })),
        },
        { type: "text", text: "看这几张。" },
      ],
    },
  ];
}

/**
 * 起一页。`attachment` 决定附件接口这一轮怎么答：
 *  - `{ kind: "ok", png, delay }`：200 + PNG（可延迟，用来观察骨架）
 *  - `{ kind: "fail-first" }`：第一个请求 404，带 `retry=` 的请求 200（重试用例）
 */
async function fixture({ width = 390, height = 844, attachment }) {
  const png = pngBase64(320, 200);
  const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
  const context = await browser.newContext({
    viewport: { width, height }, hasTouch: true, isMobile: true, acceptDownloads: true,
  });
  const page = await context.newPage();
  const errors = [];
  const seen = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));

  await page.route((url) => url.pathname.startsWith("/api/") && url.pathname !== ATTACHMENT_PATH, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [ROW] }] });
    if (/\/sessions$/.test(path)) return json(route, { items: [ROW] });
    if (/\/api\/agents\/[^/]+\/sessions\/[^/?]+$/.test(path)) {
      return json(route, { sessionId: "s1", meta: { running: false }, messages: messagesOf(), total: 2, tailStart: 0 });
    }
    return json(route, {});
  });
  /*
   * 附件接口用**路径全等**匹配，不用 `/\/api\/attachment/`：
   * 后者在 dev 下会连 `/src/api/attachments.ts`（模块脚本）一起吞掉，
   * 页面拿到 `image/png` 的 JS 直接白屏（`tool-images.mjs` 用 dev server 跑时踩过）。
   */
  await page.route((url) => url.pathname === ATTACHMENT_PATH, async (route) => {
    const url = new URL(route.request().url());
    seen.push(url.search);
    if (attachment.kind === "fail-first" && url.searchParams.get("retry") === null) {
      return route.fulfill({ status: 404, contentType: "text/plain", body: "gone" });
    }
    if (attachment.kind === "ok" && attachment.delay !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, attachment.delay));
    }
    return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from(png, "base64") });
  });

  await page.goto(`${APP}/?agent=a1&project=p1&session=s1`, { waitUntil: "domcontentloaded" });
  return { browser, context, page, errors, seen };
}

/** 图片触发器的状态（`data-image-state`）与几何。 */
const imageState = (page, testId) => page.evaluate((id) => {
  const trigger = document.querySelector(`[data-testid="${id}"]`);
  if (trigger === null) return null;
  const skeleton = trigger.querySelector('[data-testid="image-skeleton"]');
  const img = trigger.querySelector("img");
  const box = trigger.getBoundingClientRect();
  return {
    state: trigger.getAttribute("data-image-state"),
    busy: trigger.getAttribute("aria-busy"),
    skeleton: skeleton !== null,
    skeletonBox: skeleton === null ? null : [Math.round(skeleton.getBoundingClientRect().width), Math.round(skeleton.getBoundingClientRect().height)],
    box: [Math.round(box.width), Math.round(box.height)],
    imgOpacity: img === null ? null : getComputedStyle(img).opacity,
    loaded: img !== null && img.complete && img.naturalWidth > 0,
  };
}, testId);

/* ══ ① 加载骨架 + ③ 双指缩放 + ④ 保存（慢网一页跑完） ═══════════════════ */
{
  const { browser, context, page, errors, seen } = await fixture({ attachment: { kind: "ok", delay: 1500 } });
  try {
    await page.waitForSelector('[data-testid="message-image"]', { timeout: 20_000 });
    await page.waitForTimeout(200);

    /* ── ① 骨架：请求还没回来时 ── */
    const loading = await imageState(page, "message-image");
    check("慢网：触发器的状态是 loading", loading !== null && loading.state === "loading", JSON.stringify(loading));
    check("慢网：有骨架（不是空白图位）", loading !== null && loading.skeleton === true, JSON.stringify(loading?.skeleton));
    check("慢网：骨架撑开了尺寸（不塌陷）", loading !== null && loading.skeletonBox[0] > 0 && loading.skeletonBox[1] >= 100,
      JSON.stringify(loading?.skeletonBox));
    check("慢网：图片自己先藏起来（不闪一张半成品）", loading !== null && loading.imgOpacity === "0", String(loading?.imgOpacity));
    check("慢网：按钮对读屏报 busy", loading !== null && loading.busy === "true", String(loading?.busy));

    /* ── 加载完成：骨架与真实图片互斥 ── */
    await page.waitForFunction(
      () => document.querySelector('[data-testid="message-image"]')?.getAttribute("data-image-state") === "ready",
      undefined, { timeout: 20_000 },
    );
    const ready = await imageState(page, "message-image");
    check("加载完成：状态变 ready", ready.state === "ready", String(ready.state));
    check("加载完成：骨架卸载（不是藏起来）", ready.skeleton === false, String(ready.skeleton));
    check("加载完成：图片可见且已解码", ready.loaded === true && ready.imgOpacity === "1",
      `loaded=${ready.loaded} opacity=${ready.imgOpacity}`);
    check("加载完成：撤销 aria-busy", ready.busy === null, String(ready.busy));

    /* ── ⑤ 缩略图（P4）：列表用缩略、查看器用原图 ── */
    const srcs = await page.evaluate(() => ({
      message: document.querySelector('[data-testid="message-image"] img')?.getAttribute("src") ?? null,
      tools: [...document.querySelectorAll('[data-testid="turn-tool-images"] img')].map((img) => img.getAttribute("src") ?? ""),
    }));
    check("缩略图：消息图的 src 带 w=320", (srcs.message ?? "").includes("w=320"), String(srcs.message).slice(0, 90));
    check("缩略图：工具图的 src 带 w=160（4 张都带）",
      srcs.tools.length === 4 && srcs.tools.every((src) => src.includes("w=160")),
      JSON.stringify(srcs.tools.map((src) => src.slice(-24))));
    const sawMessageThumb = seen.some((search) => search.includes("w=320"));
    const sawToolThumb = seen.some((search) => search.includes("w=160"));
    check("缩略图：请求确实带 w 发出去了", sawMessageThumb && sawToolThumb, seen.join(" | "));

    /* ── ③ 双指缩放（真触摸） ── */
    await page.locator('[data-testid="message-image"]').click();
    await page.waitForSelector('[data-testid="image-viewer"]', { timeout: 8_000 });
    await page.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid="image-viewer-img"]');
        return img !== null && img.complete && img.naturalWidth > 0;
      },
      undefined, { timeout: 15_000 },
    );

    /* 查看器拿的是原图：放大看细节不能被缩略图限制 */
    const viewerSrc = await page.locator('[data-testid="image-viewer-img"]').getAttribute("src");
    check("缩略图：查看器用原图（src 不带 w）",
      (viewerSrc ?? "").includes("/api/attachment") && !(viewerSrc ?? "").includes("w="),
      String(viewerSrc).slice(0, 90));

    const stage = await page.locator('[data-testid="image-viewer-stage"]').boundingBox();
    const cx = Math.round(stage.x + stage.width / 2);
    const cy = Math.round(stage.y + stage.height / 2);
    const touchActionOf = () => page.evaluate(
      () => getComputedStyle(document.querySelector('[data-testid="image-viewer-stage"]')).touchAction,
    );
    const zoomOf = () => page.evaluate(
      () => Number(document.querySelector('[data-testid="image-viewer-stage"]').getAttribute("data-zoom")),
    );

    check("双指：没放大时 touch-action 允许纵向滚动", (await touchActionOf()) === "pan-y", await touchActionOf());

    const cdp = await context.newCDPSession(page);
    const points = (left, right) => [
      { x: cx - left, y: cy, id: 1 },
      { x: cx + right, y: cy, id: 2 },
    ];
    /*
     * 手势期间**不写 React 状态**（frontend 2.19）：缩放要量的是**画面上图片的实际宽度**，
     * `data-zoom` 是"提交后的值"，松手前不该变 —— 拿它当手势中的断言会永远读到旧值。
     */
    const imgWidthOf = () => page.evaluate(
      () => Math.round(document.querySelector('[data-testid="image-viewer-img"]').getBoundingClientRect().width),
    );
    const baseWidth = await imgWidthOf();

    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(25, 25) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(50, 50) });
    await page.waitForTimeout(120);
    const liveWidth = await imgWidthOf();
    const duringZoom = await zoomOf();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(120);
    const spreadAfterRelease = await zoomOf();
    check("双指：手势中图片立即跟手（两指距离 ×2 → 显示宽度 ×2）",
      baseWidth > 0 && Math.abs(liveWidth / baseWidth - 2) <= 0.1, `${baseWidth}→${liveWidth}px`);
    check("双指：手势中不写 React 状态（data-zoom 还是旧值）", Math.abs(duringZoom - 1) <= 0.01, String(duringZoom));
    check("双指：松手后缩放被提交（不是一闪而过）", Math.abs(spreadAfterRelease - 2) <= 0.1, String(spreadAfterRelease));
    check("双指：放大后 touch-action 变成 none（拖动归图片）", (await touchActionOf()) === "none", await touchActionOf());

    /* 上界：继续拉开到 5 倍距离 → 夹在 4 */
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(25, 25) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(125, 125) });
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(120);
    const clamped = await zoomOf();
    check("双指：距离 ×5 → 夹在上界 4", Math.abs(clamped - 4) <= 0.01, String(clamped));

    /* 下界：捏到很小 → 回到 1，不是 0.5 */
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(25, 25) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(3, 3) });
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(120);
    check("双指：捏到底回到 1（下界 1）", (await zoomOf()) === 1, String(await zoomOf()));

    /* 与按钮共用同一份 zoom 状态 */
    await page.locator('[data-testid="zoom-in"]').click();
    await page.waitForTimeout(200);
    check("双指 / 按钮共用同一个 zoom（按钮放大后 stage 的 data-zoom 跟着变）",
      Math.abs((await zoomOf()) - 1.5) <= 0.01, String(await zoomOf()));
    await page.locator('[data-testid="zoom-reset"]').click();
    await page.waitForTimeout(200);

    /* ── ④ 保存 ── */
    const save = page.locator('[data-testid="image-save"]');
    check("保存：工具条有「保存」", (await save.count()) === 1, String(await save.count()));
    const saveBox = await save.boundingBox();
    check("保存：命中区 ≥44（手机可点）", saveBox !== null && saveBox.height >= 44, JSON.stringify(saveBox));
    const downloadPromise = page.waitForEvent("download", { timeout: 8_000 });
    await save.click();
    const download = await downloadPromise;
    check("保存：点击真的产生一次下载", download !== null);
    check("保存：文件名可读（取自附件路径，不是 attachment）",
      download.suggestedFilename() === "shot-1.png", download.suggestedFilename());

    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    check("关闭查看器后不再显示", (await page.locator('[data-testid="image-viewer"]').count()) === 0);
    check("整页无 pageerror", errors.length === 0, errors[0] ?? "");
  } finally {
    await context.close();
    await browser.close();
  }
}

/* ══ ② 失败 + 重试 ═══════════════════════════════════════════════════ */
{
  const { browser, context, page, errors, seen } = await fixture({ attachment: { kind: "fail-first" } });
  try {
    await page.waitForSelector('[data-testid="message-image"]', { timeout: 20_000 });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="message-image"]')?.getAttribute("data-image-state") === "failed",
      undefined, { timeout: 20_000 },
    );

    const failed = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="image-failure-row"]');
      const button = document.querySelector('[data-testid="image-retry"]');
      return {
        text: document.querySelector('[data-testid="image-failure"]')?.textContent?.trim() ?? null,
        row: row !== null,
        retry: button === null ? null : { text: button.textContent?.trim(), h: Math.round(button.getBoundingClientRect().height) },
        trigger: document.querySelector('[data-testid="message-image"]')?.getAttribute("data-image-state"),
      };
    });
    check("失败：有文案（role=status）", failed.text !== null && failed.text.length > 0, String(failed.text));
    check("失败：文案旁边有「重新加载」", failed.retry !== null && failed.retry.text === "重新加载", JSON.stringify(failed.retry));
    check("失败：重试按钮命中区 ≥44（手机可点）", failed.retry !== null && failed.retry.h >= 44, JSON.stringify(failed.retry));
    check("失败：不留骨架（那是「还在加载」的语义）",
      (await page.locator('[data-testid="image-skeleton"]').count()) === 0);

    // 5 张图（1 消息 + 4 工具）用同一个 URL，所以都会失败；只点消息图那一个
    await page.locator('[data-testid="image-failure-row"]').first()
      .locator('[data-testid="image-retry"]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="message-image"]')?.getAttribute("data-image-state") === "ready",
      undefined, { timeout: 20_000 },
    );
    const retried = await imageState(page, "message-image");
    check("重试：成功后状态变 ready、图出现", retried.state === "ready" && retried.loaded === true, JSON.stringify(retried));
    check("重试：这一张的失败文案消失",
      (await imageState(page, "message-image")) !== null
      && (await page.evaluate(() => document.querySelector('[data-testid="message-image"]')
        ?.closest('[data-testid="image-failure-row"]') === null)));
    check("重试：重试请求带 retry=N", seen.some((search) => /[?&]retry=\d+/.test(search)), seen.join(" | "));
    check("重试：正常请求的 URL 不被污染（第一次请求没有 retry）",
      seen.filter((search) => /retry=/.test(search)).length < seen.length, seen.join(" | "));
    check("重试：整页无 pageerror", errors.length === 0, errors[0] ?? "");
  } finally {
    await context.close();
    await browser.close();
  }
}

/* ══ ⑤ 三档宽度：图片区域不横向溢出 ═══════════════════════════════════ */
for (const width of [320, 360, 390]) {
  const { browser, context, page } = await fixture({ width, height: 844, attachment: { kind: "ok" } });
  try {
    await page.waitForFunction(
      () => document.querySelector('[data-testid="message-image"]')?.getAttribute("data-image-state") === "ready",
      undefined, { timeout: 20_000 },
    );
    await page.waitForTimeout(400);
    const layout = await page.evaluate(() => {
      const root = document.documentElement;
      const rects = [...document.querySelectorAll(
        '[data-testid="message-image"], [data-testid="turn-tool-images"] img, [data-testid="turn-tool-images"]',
      )].map((node) => {
        const box = node.getBoundingClientRect();
        return { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) };
      });
      return {
        scroll: root.scrollWidth, client: root.clientWidth,
        overflow: rects.filter((box) => box.right > root.clientWidth + 1 || box.left < -1),
        zero: rects.filter((box) => box.width === 0).length,
        count: rects.length,
      };
    });
    check(`[${width}] 图片区域不横向溢出（页面 scrollWidth = clientWidth）`, layout.scroll === layout.client,
      `${layout.scroll}/${layout.client}`);
    check(`[${width}] 每个图片区域都在视口内`, layout.overflow.length === 0, JSON.stringify(layout.overflow.slice(0, 3)));
    check(`[${width}] 图片有真实宽高（不是 0 宽的假通过）`, layout.zero === 0 && layout.count > 0,
      `zero=${layout.zero} count=${layout.count}`);
  } finally {
    await context.close();
    await browser.close();
  }
}

console.log(`\n${failures.length === 0
  ? "图片交互契约通过（骨架 / 重试 / 双指 / 保存 / 不溢出）"
  : `图片交互契约失败 ${failures.length} 项：${failures.join("、")}`}`);
if (failures.length > 0) process.exit(1);
