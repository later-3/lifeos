# 参考项目总账（跨项目视图；由体检脚本校验）

> 角色：知识　类型：总账　状态：**已改组（2026-12-02，Task 0007）**
>
> **这份文件不再手工维护。** 它曾经是"所有 Agent 共用的唯一索引"，但两份手工清单必然漂移
> （本文件曾长期写着「pi 是 submodule」——它从来不是；LibreChat 的 commit 也停在过去）。
>
> 参考体系的**事实源**现在是各项目自己的登记表：
>
> | 项目 | 登记表 |
> |---|---|
> | **lifeos** | `projects/lifeos/knowledge/references/index.md`（71 项，含路径 / commit / 面 / 形态） |
> | 其它项目 | 各自的 `knowledge/references/index.md`（要用时自建） |
>
> 本文件只剩一个职责：**跨项目总账**——回答"这份副本被哪些项目登记了"。它由 `pnpm reference:check` 的输出
> 与各登记表对照得出；两处不一致时以各登记表为准，并回来修本文件。

## 参考根（唯一）

`~/.lifeos/reference/` —— 整目录 gitignored、可整删重拉。
`~/Code/reference/` 已于 2026-12-02 并入（同卷 `mv`，原子）；`~/Code/pi-web`、`~/Code/opc-os/*`
是产品仓 / 别人的工作区，**不属参考体系**，不在这里登记。

## 副本 × 登记它的项目

| 副本 | 登记它的项目 | 备注 |
|---|---|---|
| 参考根内全部 71 项 | lifeos | 见 lifeos 的 `references/index.md`；逐项的面 / commit / 形态以它为准 |
| `~/Code/opc-os/LibreChat` | lifeos（EXTERNAL 行） | opc-os 的工作区，勿动勿搬 |
| `~/Code/deepseek-harness-chat` | lifeos（EXTERNAL 行） | 我们自己的 fork；引用必须标「我们自己的定制」 |

## 规则（历史保留，仍有效）

1. 引用写成 `名字 @ commit`，不写裸路径；路径会变，commit 不会。
2. 版本以各登记表为准，不看目录当前检出；读历史版本用 `git show <commit>:<path>`，**不 checkout**。
3. 参考只借交互、机制与取舍，不复制业务功能 / 品牌 / 代码。
4. 引用没登记的项目 = 缺陷（`pnpm reference:check` 的 C3 会红）。

## 新增 / 更新（到登记表做，不在这里）

```bash
# 拉进唯一根（浅克隆够用）
git clone --depth 1 <repo-url> ~/.lifeos/reference/<name>
# 在所在项目的 references/index.md 补一行，然后体检
pnpm reference:check
```
