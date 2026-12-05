# 0002 两个工具与共享工具契约

- 状态：accepted
- 日期：2026-12

## 背景

工具列表是常驻上下文成本。每增加一个工具，schema、描述、权限和宿主适配都要同步；多个宿主（MCP、OpenCode 进程内插件）也容易产生描述漂移。

## 决策

- 只暴露两个只读工具：`search_skills`、`locate_skill`。
- `tools/list` 的完整序列化结果 ≤ 1,200 chars。
- 工具名、描述、JSON Schema、输入校验、执行和 hint 行格式统一放在 `src/toolset.ts`。
- MCP 适配层用 StandardSchema 适配器把共享 JSON Schema 原样暴露给 `tools/list`；OpenCode 插件直接消费同一份定义。
- 链式解析、id 归一化和预算约束写进工具描述/实现，不新增第三个工具。

## 后果

- 新能力优先通过现有工具的参数或描述解决；新增工具需要重新评估 1,200 chars 预算。
- 宿主绑定保持很薄，测试可以同时覆盖 MCP 和 OpenCode 的同一份契约。
- 工具描述承担一部分触发与链式提示；这是固定成本，远小于注入全量技能描述。

## 备选方案

- 三个工具（增加 `read_skill_file` 或 `status`）：被拒；违反 path-only 或增加常驻 schema。
- 每个宿主各自维护工具描述：被拒；会产生漂移。
