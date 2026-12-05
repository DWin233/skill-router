# 0001 Path-only 路由

- 状态：accepted
- 日期：2026-12

## 背景

本地技能库有 200+ 个技能。把技能正文或全量文件树交给模型会放大上下文和权限面；同时宿主已经有成熟的 read 工具和权限模型。早期方案曾提供 `read_skill_file`、分页和资源读取，复杂度和攻击面都偏高。

## 决策

Router 只返回路径和元数据：

- `search_skills` 返回 `id`、`summary`、`path`、`domain`、`sizeBytes`、`score`。
- `locate_skill` 返回 description、`path` / `baseDir`、`topLevelDirs` 和元数据。
- 不返回正文、资源内容、递归文件列表，也不接受调用方传入的路径。
- 模型拿到 `path` 后用宿主原生 read 工具读取 `SKILL.md`。

## 后果

- 宿主需要放行 `roots[].path` 和 `allowedSymlinkTargets`；权限由用户配置。
- 技能链式调用由 Agent 逐级定位和读取，Router 不嵌套执行。
- 路径交出后的最终读取由宿主决定；扫描期白名单只防意外越界，不承诺抵御同一用户的恶意重定向竞态。
- 可以减少内容读取、分页、二进制、UTF-8 和路径穿越类攻击面。

## 备选方案

- `read_skill_file` / 内容代理：被拒；会把内容读取和权限问题带回 Router。
- MCP Resources / Prompts：被拒；宿主不会自动调用，且会重新造成上下文膨胀。
- 把中央库注册为原生 skills root：被拒；首轮 token 随技能数增长。
