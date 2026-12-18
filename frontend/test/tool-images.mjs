import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

/**
 * 工具图提到过程区外的**契约**（Task 0043）。
 *
 * 三件事，缺一条都不算达成：
 *  ① 不点任何东西就能看到图（用户诉求「图片是一轮产出的东西，不是过程的一部分」）；
 *  ② 过程区里不再重复渲染同一张（同一个对象一处显示，api 2.7）；
 *  ③ 超过上限时给「还有 N 张」，点开看得到全部。
 *
 * ## 活性
 *
 * 把 `Message.tsx` 里那行 `<TurnToolImages plan={toolImages} />` 去掉（= 图只在过程区内）
 * → 第 ① 条必红（不点击时 0 张）。已手工验过一次，见本任务 `phases/P2-P4` 的对照检查。
 *
 * ## 为什么自己造图片字节
 *
 * 夹具要断言**几何**（4 张一行），而 `1×1` 的占位 PNG 尺寸是 0×0 语义（`object-contain` 下无可测宽高）。
 * 所以这里现生成 320×200 / 200×200 / 200×320 三种真实尺寸的 PNG —— 只在测试进程内生成，不入库。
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

/** 生成一张纯色 PNG（RGB），返回 base64（不含 `data:` 前缀）。 */
function pngBase64(width, height, rgb = [80, 120, 200]) {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3)]);
  for (let x = 0; x < width; x += 1) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const body = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return body.toString("base64");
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
const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

/** 一个助手轮：`perTool` 是每个工具块的图片数；返回该页。 */
async function fixture({ perTool, text = "看这几张图。", png }) {
  let n = 0;
  const blocks = perTool.map((count, i) => ({
    type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `/tmp/s${i}.png` }, result: "ok",
    ...(count > 0 ? { images: Array.from({ length: count }, () => ({ url: `/api/attachment?path=%2Ftmp%2Fshot-${n++}.png`, mimeType: "image/png" })) } : {}),
  }));
  if (text !== "") blocks.push({ type: "text", text });
  const messages = [
    { id: "u1", role: "user", text: "看图", blocks: [{ type: "text", text: "看图" }], at: 1 },
    { id: "a1", role: "assistant", text, at: 2, stopReason: "end", blocks },
  ];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 160)));
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [ROW] }] });
    if (/\/sessions$/.test(path)) return json(route, { items: [ROW] });
    if (/\/api\/agents\/[^/]+\/sessions\/[^/?]+$/.test(path)) {
      return json(route, { sessionId: "s1", meta: { running: false }, messages, total: 2, tailStart: 0 });
    }
    return json(route, {});
  });
  /* Playwright 里**后注册的先匹配**：图片路由必须在 catch-all 之后注册，否则会被当成普通 API。 */
  await page.route(/\/api\/attachment/, async (route) => {
    await route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from(png, "base64") });
  });
  await page.goto(`${APP}/?agent=a1&project=p1&session=s1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-message-id]", { timeout: 20_000 });
  await page.waitForTimeout(1600);
  return { page, errors };
}

try {
  const wide = pngBase64(320, 200);

  /* ── ① 不点任何东西就看得见 ── */
  for (const [label, perTool, expected] of [
    ["1 张", [1], 1],
    ["3 张", [1, 1, 1], 3],
    ["正好 4 张", [1, 1, 1, 1], 4],
  ]) {
    const { page, errors } = await fixture({ perTool, png: wide });
    const r = await page.evaluate(() => ({
      outside: document.querySelectorAll('[data-testid="turn-tool-images"] img').length,
      inProcess: document.querySelectorAll('[data-testid="tool-image"] img').length,
    }));
    check(`不点任何东西就看得见这 ${label}`, r.outside === expected, JSON.stringify(r));
    check(`${label}：过程区里不重复渲染`, r.inProcess === 0, `inProcess=${r.inProcess}`);
    check(`${label}：无 pageerror`, errors.length === 0, errors[0] ?? "");
    await page.close();
  }

  /* ── ③ 超过上限：`还有 N 张` + 点开看全部 ── */
  {
    const { page } = await fixture({ perTool: [4, 4], png: wide });
    const before = await page.evaluate(() => ({
      shown: document.querySelectorAll('[data-testid="turn-tool-images"] img').length,
      more: document.querySelector('[data-testid="tool-images-more"]')?.textContent?.trim() ?? null,
    }));
    check("8 张时默认只显示 4 张", before.shown === 4, JSON.stringify(before));
    check("8 张时给「还有 4 张」", before.more === "还有 4 张", JSON.stringify(before.more));
    await page.locator('[data-testid="tool-images-more"]').click();
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => ({
      shown: document.querySelectorAll('[data-testid="turn-tool-images"] img').length,
      more: document.querySelector('[data-testid="tool-images-more"]')?.textContent?.trim() ?? null,
    }));
    check("点开后显示全部 8 张", after.shown === 8, JSON.stringify(after));
    check("点开后按钮变成「收起」", after.more === "收起", JSON.stringify(after.more));
    await page.close();
  }

  /* ── 几何：4 张必须在同一行（这正是"上限 4"的依据，横/方/竖三种比例都要成立）── */
  for (const [shape, png] of [["横图 320×200", pngBase64(320, 200)], ["方图 200×200", pngBase64(200, 200)], ["竖图 200×320", pngBase64(200, 320)]]) {
    const { page } = await fixture({ perTool: [4], png });
    const g = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('[data-testid="turn-tool-images"] img')];
      const tops = new Map();
      for (const img of imgs) {
        const top = Math.round(img.getBoundingClientRect().top);
        tops.set(top, (tops.get(top) ?? 0) + 1);
      }
      const box = document.querySelector('[data-testid="turn-tool-images"]');
      return {
        rows: [...tops.values()],
        count: imgs.length,
        w: Math.round(box.getBoundingClientRect().width),
        cell: imgs.length === 0 ? null : [Math.round(imgs[0].getBoundingClientRect().width), Math.round(imgs[0].getBoundingClientRect().height)],
      };
    });
    /* 4 张一行是"上限 = 4"的全部理由；比例一变就换行，说明格子尺寸漏了约束 */
    check(`几何（${shape}）：4 张在同一行`, g.rows.length === 1 && g.count === 4, JSON.stringify(g));
    check(`几何（${shape}）：格子尺寸固定 160×192（不随图片比例漂移）`,
      g.cell !== null && g.cell[0] === 160 && g.cell[1] === 192, JSON.stringify(g.cell));
    await page.close();
  }

  /* ── 全部无图时整块不渲染（不能留一条空容器）── */
  {
    const { page } = await fixture({ perTool: [0], png: wide });
    const n = await page.evaluate(() => document.querySelectorAll('[data-testid="turn-tool-images"]').length);
    check("没有工具图时整块不渲染", n === 0, `${n} 个容器`);
    await page.close();
  }
} finally {
  await browser.close();
}

console.log(`\n${failures.length === 0 ? "工具图契约通过（不点可见 / 不重复 / 还有 N 张 / 几何）" : `工具图契约失败 ${failures.length} 项`}`);
if (failures.length > 0) process.exit(1);
