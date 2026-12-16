# Task worktree 目录名含 `#` 时 Vite dev/build 全挂

> 状态：现行（2026-12-15，Task 0031 实测）· 失效条件：Task 目录命名规范去掉 `#`，或 Vite 升级修复含 `#` 路径的 transform

## 现象

Task 目录名含 `#`（如 `0031-#152-访客组…`，标题来自 issue 号）时，在 `<Task>/repo` 里起 Vite：

- **dev**：启动打印警告 `The project root contains the '#' character … may not work`，页面空白，模块请求报 `SyntaxError: Unexpected token '{'`（浏览器把 URL 中 `#` 后当 fragment，模块加载被截断/拒绝 transform）；
- **build**：直接失败，挂在 `frontend/index.html` 的 transform（Rollup 管线同样拒绝）。

## 为什么软链绕不过

`ln -s` 到无 `#` 路径再起——**无效**。Vite 会 resolve 符号链接到真实路径（`resolve.preserveSymlinks` 默认 false），真实路径仍含 `#`。

## 正确做法

把 worktree **rsync 复制**到无 `#` 的副本目录，在副本里 dev/build/跑测试：

```bash
RUN=~/.lifeos-dev/<NNNN>-run
rsync -a --delete --exclude node_modules --exclude dist --exclude .git "<Task>/repo/" "$RUN/"
ln -s "<Task>/repo/node_modules" "$RUN/node_modules"
ln -s "<Task>/repo/frontend/node_modules" "$RUN/frontend/node_modules"
cd "$RUN" && pnpm build && pnpm check:size   # dev / preview / Playwright 测试同理
```

- 代码改动仍在 worktree；每次改动后重跑这条 rsync（只同步 src/test 时可缩小范围）；
- 用完删副本（`rm -rf "$RUN"`），不污染 `~/.lifeos-dev/`。

## 预防

1. 起 vite 前先看启动警告，见 `'#' character` 直接走副本方案，**不要先试软链**（白花时间）；
2. 根因在 Task 目录命名允许 `#`（`NNNN-#issue-标题`）——是否规范化目录名（去 `#`）属架构决策，待定；
3. 端口分配仍走 `scripts/dev-port.mjs`（claim 以 worktree 路径登记，release 同路径），副本只是**构建/测试工作目录**，不是第二套实例。
