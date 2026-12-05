# 开发与发布

## 环境

- Node.js 26+
- Bun 1.4+（仅构建需要）
- npm（安装依赖；也可以使用 Bun）

```powershell
npm ci
npm test
npm run typecheck
npm run build
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm test` | `node --test` 全量测试 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Bun 打包 `dist/server.mjs` |
| `npm run build:hosts` | 从 `hosts/config.template.jsonc` 刷新自包含 `hosts/{codex,agy,opencode}` 并组装 `dist/hosts/*` |
| `npm run build:exe` | 可选单文件 exe（约 110 MB） |
| `npm run verify` | 测试 + 类型检查 |

测试数量和产物体积以 `npm test` / `npm run build` 的实际输出为准，不在文档里维护固定基线。

## 目录结构

```text
src/core/       config、frontmatter、scanner、security、text/rank、catalog、hint
src/toolset.ts  共享工具契约（工具名、描述、JSON Schema、输入校验、执行）
src/adapters/   MCP stdio server（官方 SDK v2）、CLI
src/index.ts    入口（无参数/mcp -> MCP，否则 CLI）
hosts/          Codex/Agy/OpenCode 自包含插件包；OpenCode 源码在 src/hosts/opencode.ts
                config.template.jsonc 为公共模板；config.jsonc 为本地个人配置（不入库）
scripts/        build-hosts.ts
shared/skills/  bootstrap skill 源文件
tests/          node --test 测试与 fixture
docs/           架构、检索、配置、宿主、协议、开发文档与 ADR
```

## 架构

模块边界、依赖方向、path-only、触发层和安全不变量见 [架构](architecture.md)。本文只保留构建、测试和发布相关信息。

## 依赖与许可证

运行时源码依赖：

- `@modelcontextprotocol/server@2.4.0`（Apache-2.0，内部依赖 zod）

运行时依赖由 Bun 打包进 `dist/server.mjs`，运行时不需要 `node_modules`。开发依赖：`typescript@5.9.3`、`@types/node@26.6.5`。

仓库同时维护：

- `package-lock.json`（`npm ci` 可复现）
- `bun.lock`（Bun 安装/构建）

新增或升级依赖时：

1. 更新 `package.json` 精确版本
2. 重新生成两个 lockfile
3. 运行 `npm ci` 验证
4. 如新增第三方代码，更新 `NOTICE`

## 测试

| 文件 | 重点 |
| --- | --- |
| `mcp.test.ts` | SDK 双协议、`_meta`、`-32022`、工具 schema、错误语义、并发、背压、EPIPE、>1 MB |
| `e2e.test.ts` | 构建产物 legacy + modern 全流程 |
| `hosts.test.ts` | 三端插件包结构与安装契约 |
| `toolset.test.ts` | 共享工具契约、输入校验、执行、hint 行格式 |
| `real-library.test.ts` | 真实库不变量；库不存在时 skip |
| `search-eval.test.ts` | 真实任务评估集，独立于 smoke 查询 |
| 其他 | config、frontmatter、scanner、security、search、hint、catalog、CLI |

真实库验收使用不变量而不是固定数量：`indexed === scanned - excluded`、diagnostics 只允许 `broken-symlink`、关键技能存在、逻辑路径和真实路径都存在。

## 真实宿主验证

三端安装和权限见 [宿主集成](hosts.md)。

最小验证：

```powershell
npm run build:hosts

# Codex
codex plugin marketplace add C:\path\to\skill-router\dist\hosts\codex-marketplace
codex plugin add skill-router@skill-router-local
# 在 Codex 中 /mcp 查看 skill-router，然后调用 search_skills

# Agy
agy plugin validate --strict hosts\agy
agy plugin install hosts\agy
# 调用 skill-router_router 下的 search_skills

# OpenCode
# plugins 加入 hosts/opencode（或 dist/hosts/opencode）
opencode api GET /api/plugin
opencode api GET /api/skill
```

MCP 直连三模式（OpenCode）：

- `2026-07-28`
- `auto`
- `legacy`

三种模式都应报告 `connected`。

## 发布检查

1. `npm ci`
2. `npm test`
3. `npm run typecheck`
4. `npm run build`
5. `npm run build:hosts`
6. 真实库 `status --json` / `status --check-hosts`
7. Codex/Agy 实际调用 `search_skills` 返回路径
8. OpenCode 三种 protocol 连接
9. 检查 `dist/server.mjs` 体积与 `NOTICE`
10. 提交；不要提交 `dist/`、`node_modules/`、`hosts/config.jsonc`（个人配置）

完整设计决策和验收契约见 [架构](architecture.md) 与 [ADR](adr/README.md)。

## 文档边界

- **当前行为**：`docs/*.md` + code + tests。文档与实现冲突时，以 code/tests 为准并更新文档。
- **决策理由**：`docs/adr/`。ADR 不可改；新决定追加新 ADR，旧 ADR 标记 superseded。
- **历史**：git history。不再维护需要同步的设计稿；外部设计一次拆入文档和 ADR 后删除。
- 文档不复制完整 prompt、config 或 tool description；只链接源文件或测试。
