# knowledge/

知识库：可复用的领域知识，就是文档。

- 按主题组织，不按时间；
- 每条写清出处（来源 + 日期）与失效条件；
- 来源变了，在条目里写明；过期的更新或删除。

## 怎么找（按需要读，不常驻）

这里只给目录索引；具体某份文档的内容由下一层 `AGENTS.md` 列：

| 想找什么 | 进哪 |
|---|---|
| **系统事实**：组件、数据流、边界、实现位置（如检视模式、会话、记忆、家目录结构） | [`architecture/`](./architecture/AGENTS.md) |
| **单个页面的设计**：背景、数据与关系、交互、状态（对话页、文件面板、助手配置…） | [`design/`](./design/AGENTS.md) |
| **需求**：场景、功能需求、权限、验收 | [`requirements/`](./requirements/AGENTS.md) |
| **参考体系**：参考哪些项目、在哪、什么版本、给哪个面用（登记） | [`references/index.md`](./references/index.md)（唯一参考根 `~/.lifeos/reference/`；`pnpm reference:check` 校验） |
| **对标项目与借什么/不借什么（按场景，按面分节）** | [`references/baseline.md`](./references/baseline.md)（每个场景一行：参照点 `名字 @ commit` + 仓内相对路径:行号；A 前端 / B 后端架构 / C 测试 / D 文档素材 / E 方法论 / F 元） |
