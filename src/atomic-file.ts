// 原子写文本文件（tmp + rename）：写到一半崩溃不会留下半截文件。
// 由 server（身份/配置）、session-views（未读状态）、review-comments、tasks 等共用，
// 避免多份实现漂移。
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 临时文件名后缀：**每个 writer 一个**（`<pid>-<随机>`），不是固定的 `.tmp`。
 *
 * 为什么必须随机（reviewer 0005 · P7-a 的 P2-1，实测）：固定 `.tmp` 时，同一文件的两路并发写
 * 会互相抢同一个临时路径：A 写完 tmp、B 把它覆盖/删掉、A 的 `rename` 就报 ENOENT。
 * 实测 `8 路并发 writeTextAtomic` → 抛 7 个 ENOENT（最终内容是某个完整 writer，**没有半截**）。
 *
 * 加随机后缀之后，并发写变成"各写各的 tmp、最后一个 rename 胜出" —— 仍是原子替换，
 * 但不会互相踩。`pid` 在里面是为了多进程时也不撞（本产品写入口都在一个进程，但 helper 是共用的）。
 */
function tmpSuffix(): string {
  return `${process.pid}-${randomBytes(6).toString("hex")}`;
}

export async function writeTextAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${tmpSuffix()}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    /*
     * 失败时**不静默**（backend 2.9）：清掉自己那个 tmp（避免留垃圾），再把原因抛出去。
     * 千万不要在这里 catch 掉 —— 调用方需要知道"这次没写成"。
     */
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}
