# 0003 渐进披露触发架构

- 状态：accepted
- 日期：2026-12

## 背景

模型需要知道本地技能库存在，但不能把 200+ 个技能描述全部注入上下文；不同宿主对 skill、MCP instructions、hooks 和 always-on rules 的支持也不一致。

## 决策

采用四层触发，按宿主可用能力组合：

1. **bootstrap skill**：只常驻 `skill-router` 的 name + description，正文按需加载。
2. **工具描述 + MCP instructions**：工具描述始终可见，承担何时调用、链式解析和 id 归一化；instructions 只做指针 + 兜底（优先加载 skill，否则直接用工具）。
3. **首轮 hint hook**：命中时注入 1–2 行，可选、可关闭。
4. **always-on 宿主规则**：可选，不作为本项目宿主包的前提。

具体约束：

- 不把中央库注册为宿主原生 skills root。
- 链式调用的细节放在 bootstrap 正文；工具描述只保留一句常驻触发和归一化规则。
- Agy 包不附带 `rules/AGENTS.md`；触发由 skill description、eager tool descriptions、MCP instructions 和首轮 hint 负责。
- 不把完整 prompt 复制进文档；以 `shared/skills/skill-router/SKILL.md` 和 `src/toolset.ts` 为准。

## 后果

- 不同宿主的能力差异被显式记录在 [宿主集成](../hosts.md)。
- 模型不加载 bootstrap 时仍能通过工具描述和 instructions 工作；加载后获得完整 chaining 规则。
- 需要维护的常驻文本只有 skill description、工具描述和一条 instructions 指针，成本固定且不随技能数增长。

## 备选方案

- 注入所有技能 description：被拒；首轮 token 随技能数增长。
- 只依赖 always-on rules：被拒；不同宿主不一致，且会重复 skill/tool 描述。
- 只依赖 bootstrap skill：被拒；模型可能不加载，缺少兜底。
