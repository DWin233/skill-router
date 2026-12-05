# 开发与发布

## 环境

- Node.js 26+
- Bun 1.4+（仅冻结 rc.1 fallback 构建需要）
- npm（安装依赖；也可以使用 Bun）

```powershell
npm ci
npm test
npm run typecheck
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `npm test` | `node --test` 全量测试 |
| `npm run typecheck` | `tsc --noEmit` |
| `node src/index.ts serve` | 前台启动本地 HTTP MCP daemon（Node 26 直接运行 TS，无需构建） |
| `node src/index.ts daemon start\|status\|stop\|restart` | 后台 daemon 生命周期 |
| `node src/index.ts install-skill --host ...` | 安装 bootstrap skill 到宿主 skills 目录 |
| `npm run build` | 仅 fallback：Bun 打包 `dist/server.mjs` |
| `npm run build:hosts` | 仅 fallback：从 `hosts/config.template.jsonc` 刷新自包含 `hosts/{codex,agy,opencode}` 并组装 `dist/hosts/*` |
| `npm run build:exe` | 可选单文件 exe（约 110 MB） |
| `npm run verify` | 测试 + 类型检查 |

测试数量以 `npm test` 的实际输出为准；fallback 产物体积以 `npm run build` 为准，不在文档里维护固定基线。

## 目录结构

```text
src/core/       config、frontmatter、scanner、security、text/rank、catalog、hint
src/toolset.ts  共享工具契约（工具名、描述、JSON Schema、输入校验、执行）
src/adapters/   MCP stdio（官方 SDK v2）、HTTP daemon（http.ts/daemon.ts）、install-skill、CLI
src/index.ts    入口（daemon/install-skill/serve 提前分发；无参数/mcp -> stdio MCP，否则 CLI）
hosts/          Codex/Agy/OpenCode 冻结 rc.1 插件包；OpenCode 源码在 src/hosts/opencode.ts
                config.template.jsonc 为公共模板；config.jsonc 为本地个人配置（不入库）
scripts/        build-hosts.ts（fallback）、install-daemon.ps1（Task Scheduler）
shared/skills/  bootstrap skill 源文件
tests/          node --test 测试与 fixture
docs/           架构、检索、配置、宿主、协议、开发文档与 ADR
```

## Daemon（no bundle）

- 入口是 `node src/index.ts serve [--config <path>] [--host 127.0.0.1] [--port 47321]`；Node.js 26 直接剥离 TypeScript 类型运行，不需要 `bun build`。
- `src/index.ts` 在 `loadConfig` 之前分发 `daemon` 和 `install-skill`，因此 `daemon status` / `daemon stop` / `install-skill` 不依赖有效配置。`serve` 用动态 `import("./adapters/http.ts")`；stdio/CLI 路径不会加载 HTTP adapter。
- 状态文件默认是 `~/.config/skill-router/daemon.json`，可用 `SKILL_ROUTER_STATE_DIR` 覆盖；正常退出（SIGINT/SIGTERM 或 `/control/stop`）会删除。
- `scripts/install-daemon.ps1` 注册当前用户的 `skill-router-daemon` 计划任务（AtLogOn，start-when-available，失败重启 3 次）；创建 ONLOGON 任务需要管理员权限，请在提升权限的 PowerShell 中运行一次。
- `hosts/*` 和 `dist/*` 是冻结的 rc.1 fallback，不参与 daemon 运行；只有在维护 fallback 时才需要 Bun 构建。

## 架构

模块边界、依赖方向、path-only、触发层和安全不变量见 [架构](architecture.md)。本文只保留构建、测试和发布相关信息。

## 依赖与许可证

运行时源码依赖：

- `@modelcontextprotocol/server@2.4.0`（Apache-2.0，内部依赖 zod）

daemon 由 Node.js 26 直接运行 `src/index.ts`，通过 `npm ci` 安装的 `node_modules` 解析依赖，不需要打包。冻结的 `dist/server.mjs` fallback 才由 Bun 打包，运行时不需要 `node_modules`。开发依赖：`typescript@5.9.3`、`@types/node@26.6.5`。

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
| `http.test.ts` | HTTP MCP 端点、Host/Origin、404/413、malformed JSON、`/control/stop`、状态文件写入/删除 |
| `daemon.test.ts` | daemon 生命周期、状态文件、control token、无配置分发 |
| `install-skill.test.ts` | bootstrap skill 安装、unchanged/force 冲突、temp home、无配置 CLI |
| `e2e.test.ts` | 冻结构建产物 legacy + modern 全流程 |
| `hosts.test.ts` | 三端插件包结构与安装契约 |
| `toolset.test.ts` | 共享工具契约、输入校验、执行、hint 行格式 |
| `real-library.test.ts` | 真实库不变量；库不存在时 skip |
| `search-eval.test.ts` | 真实任务评估集，独立于 smoke 查询 |
| 其他 | config、frontmatter、scanner、security、search、hint、catalog、CLI |

真实库验收使用不变量而不是固定数量：`indexed === scanned - excluded`、diagnostics 只允许 `broken-symlink`、关键技能存在、逻辑路径和真实路径都存在。

## 真实宿主验证

HTTP daemon 的配置片段见 [宿主集成](hosts.md)。最小验证：

```powershell
node src/index.ts daemon start --config C:\path\to\skill-router\config.jsonc
Invoke-RestMethod http://127.0.0.1:47321/health

# Codex / Agy / OpenCode 按 docs/hosts.md 连接 /mcp
# 宿主调用 search_skills 应返回绝对路径

node src/index.ts daemon stop
```

冻结 rc.1 插件 fallback（仅在需要回滚或维护包时）：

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

stdio MCP 直连三模式（OpenCode，使用 `node src/index.ts mcp` 或冻结的 `dist/server.mjs mcp`）：

- `2026-07-28`
- `auto`
- `legacy`

三种模式都应报告 `connected`。

## 发布检查

1. `npm ci`
2. `npm test`
3. `npm run typecheck`
4. `node src/index.ts daemon start --config <config>`；`/health` + `search_skills`；`daemon stop`
5. 真实库 `status --json` / `status --check-hosts`
6. 仅当修改 fallback：`npm run build` / `npm run build:hosts`
7. Codex/Agy/OpenCode 通过 HTTP MCP 调用 `search_skills`（或 fallback 插件安装）
8. 如新增第三方代码，更新 `NOTICE`；发版时再检查 `dist/server.mjs` 体积
9. 提交；不要提交 `dist/`、`node_modules/`、`hosts/config.jsonc`（个人配置）

完整设计决策和验收契约见 [架构](architecture.md) 与 [ADR](adr/README.md)。

## 文档边界

- **当前行为**：`docs/*.md` + code + tests。文档与实现冲突时，以 code/tests 为准并更新文档。
- **决策理由**：`docs/adr/`。ADR 不可改；新决定追加新 ADR，旧 ADR 标记 superseded。
- **历史**：git history。不再维护需要同步的设计稿；外部设计一次拆入文档和 ADR 后删除。
- 文档不复制完整 prompt、config 或 tool description；只链接源文件或测试。
