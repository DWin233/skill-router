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

当前基线：252 tests，251 pass / 1 POSIX skip；`mcp.test.ts` 43 项。`dist/server.mjs` 约 0.90 MB。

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
docs/           使用、配置、宿主、协议、开发文档
```

## 架构要点

### Core

- `config.ts`：JSONC 解析、配置发现、字段校验、`PLUGIN_DATA` 种子复制
- `frontmatter.ts`：`SKILL.md` frontmatter 解析（嵌套、行内 JSON、块标量、BOM、CRLF）
- `scanner.ts`：多根目录扫描、符号链接白名单、diagnostic
- `security.ts`：路径规范化、realpath 校验、越界链接拒绝
- `text.ts` / `rank.ts`：分词、BM25 风格排序、prefix/触发词信号
- `catalog.ts`：异步索引、TTL 刷新、search/locate/hint/status

### Adapters

- `mcp.ts`：官方 SDK v2 的 `McpServer` + `serveStdio`；两个 path-only 工具；`Semaphore(32)`；legacy `initialize` 兼容 shim
- `cli.ts`：`mcp` / `search` / `locate` / `hint` / `status`；hook fail-open；退出码

### 共享工具契约

- `src/toolset.ts`：工具名、描述、JSON Schema、输入校验、执行和 hint 行格式的唯一来源
- 依赖方向：`src/core/*` <- `src/toolset.ts` <- 轻量 MCP/OpenCode/CLI 适配层
- MCP 用一个 StandardSchema 适配器把共享 JSON Schema 原样暴露给 `tools/list`，参数校验仍由共享 parser 负责；OpenCode 直接消费同一份 JSON Schema

### Hosts

- `hosts/codex`：自包含 Codex plugin（manifest、hooks、`bin/server.mjs`、config、skill）
- `hosts/agy`：自包含 Agy plugin（`mcp_config.json`、`hooks.json`、`bin/server.mjs`、config、skill）
- `hosts/opencode`：自包含进程内插件（`plugin.js`、config、skill），直接注册两个工具和 bootstrap skill
- `hosts/codex-marketplace`：构建时从 `dist/hosts/codex` 生成的本地 marketplace 包装

### 设计约束

- path-only：只读取目录项、frontmatter 和 `SKILL.md` 前缀，不读取完整正文/资源；返回体不含正文
- 不修改宿主配置，不注册原生技能根
- 单文件产物：SDK、zod 在构建期打包
- 缓存只加速扫描，不作为授权凭证；真正读取前重新校验 realpath

## 依赖与许可证

运行时源码依赖：

- `@modelcontextprotocol/server@2.4.0`（Apache-2.0，内部依赖 zod）

它们由 Bun 打包进 `dist/server.mjs`，运行时不需要 `node_modules`。开发依赖：`typescript@5.9.3`、`@types/node@26.6.5`。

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
| `real-library.test.ts` | 真实库不变量；库不存在时 skip |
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

完整设计决策和验收契约见 [PLAN.md](../PLAN.md)。
