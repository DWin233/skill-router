# 0006 完整 description 与会话内复用

- 状态：accepted（细化 [0001](0001-path-only-router.md) 的 search 返回字段；path-only 与 [0002](0002-two-tool-contract.md) 的两工具契约继续有效）
- 日期：2026-12

## 背景

此前 `search_skills` 返回的 `summary` 按 `search.maxSummaryChars`（默认 240）截断，`locate_skill` 的 `description` 也受 `index.locateDescriptionChars` 限制，索引侧另有 `index.maxDescriptionChars`。短摘要会丢失技能的适用范围和触发条件，模型难以只凭搜索结果判断技能是否适用，往往还要额外搜索或读取。另一方面，技能在当前对话里被发现之后，后续再次用到同一技能仍要重新调用 `search_skills`，浪费一次工具往返。

目标是在不引入服务端状态、不破坏 path-only（ADR 0001）和两工具契约（ADR 0002）的前提下：让搜索结果直接携带足以选择技能的完整 description，并让模型在当前对话内复用已经发现的技能。

## 决策

- `search_skills` 结果字段 `summary` 更名为 `description`，返回完整 frontmatter description（只做空白规范化，不按字段长度截断）。`locate_skill` 同样返回完整 description。
- 移除按字段长度截断 description 的配置字段：`search.maxSummaryChars`、`index.maxDescriptionChars`、`index.locateDescriptionChars`。description 的自然边界是 `limits.maxFrontmatterBytes`（8 KiB）和索引期每字段 150 个 token 的上限。旧配置中的这些键作为未知字段忽略。
- 搜索响应预算：`limit <= 5` 时完整序列化响应 ≤ 4,000 chars，`limit > 5` 时 ≤ 8,000 chars。超出预算时从最长 `description` 开始每次裁掉 32 chars，仍超预算则丢弃末尾结果，作为安全兜底。
- 复用约定写入 `search_skills` 的工具 description（一条短规则，保持 `tools/list` 完整序列化 ≤ 1,200 chars），完整规则写入四份 bootstrap `SKILL.md`：当前对话已知技能的 id/description/path 或已加载 `SKILL.md` 正文时直接复用，不再为同一技能调用 `search_skills`；已知 id 用 `locate_skill`。
- `hint` 行继续使用短 `summary`，长度上限由 `hint.maxSummaryChars`（默认 80）控制，不变。
- 复用只依赖 agent 对话中的工具结果与已加载内容：没有服务端会话状态、没有宿主插件/hook 注入会话记忆、没有新增 MCP 能力或第三个工具；仍是纯 MCP。

## 后果

- path-only（ADR 0001）不变：两个工具仍不返回 `SKILL.md` 正文、资源内容或递归文件列表。description 是 frontmatter 元数据，不是正文；执行仍由宿主原生 read 读取已知路径或复用已加载正文。
- 两工具契约（ADR 0002）不变：`tools/list` 仍在 1,200 chars 预算内。本 ADR 不重写 ADR 0001（ADR 不可变），`search_skills` 的字段以本 ADR 为准：`description` 取代原记录中的 `summary`。
- 搜索结果占用更多上下文：完整 description 比 240 字摘要长，由 4,000 / 8,000 预算和 `limit` 控制总量；预算是兜底，超长时可能截断最长 description 或丢弃末尾结果。
- 复用依赖对话上下文：宿主压缩上下文、开启新会话或切换子代理后，已发现的信息可能丢失，此时回退到 `search_skills` / `locate_skill`；Router 不保证复用一定发生。
- 移除的配置键不再生效；由于未知字段会被忽略，旧配置文件不会报错，只是不再缩短 search 输出。

## 备选方案

- 保留 240 字 `summary`：被拒；短摘要丢失适用范围，模型难以只凭搜索结果选择技能，仍要额外搜索或读取。
- 返回 `SKILL.md` 正文或内容代理：被拒；违反 path-only（ADR 0001），把内容读取和权限问题带回 Router，并放大上下文。
- 宿主 hook / 服务端会话记忆：被拒且超出范围；依赖各宿主专有机制，违反“纯 MCP、无服务端会话状态”的范围约束。
- 保留截断字段作为可配置项：被拒；默认截断仍会让模型错过完整 description，三个配置项没有对应收益。
- 增加第三个工具（如 `remember_skill`）：被拒；违反 ADR 0002 的两工具契约和 `tools/list` 预算。
