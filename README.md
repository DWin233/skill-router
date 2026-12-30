# Skill Router

面向编码代理的 path-only 本地技能路由器。它索引本地 `SKILL.md` 文件，只返回绝对路径和元数据，不返回文件正文；正文由宿主用自己的文件工具读取。

- 2 个只读 MCP 工具：`search_skills`、`locate_skill`
- 本地 HTTP MCP daemon：默认 `127.0.0.1:47321`，MCP 端点是 `/mcp`，健康检查是 `/health`
- daemon 由 Node.js 26 直接运行 TypeScript 源码，不需要构建；依赖从 `node_modules` 解析
- 共享 daemon + 宿主 HTTP MCP 配置；可选 thin 宿主插件模板（不打包）
- CLI：`mcp`、`serve`、`daemon start|stop|status|restart`、`install-skill`、`search`、`locate`、`list`、`hint`、`status`
- MCP 双协议：现代 `2026-07-28`（`server/discover` + 每请求 `_meta`）与 legacy `<= 2025-11-25`（`initialize` 握手）
- 不修改宿主配置，不把中央技能库注册为宿主原生 skills root；索引只读取 `SKILL.md` 的 frontmatter 和正文前缀

## 快速开始（daemon-first）

要求 Node.js 26+。daemon 直接运行 `src/index.ts`，不需要 Bun，也不需要先构建。

```powershell
git clone https://github.com/DWin233/skill-router
cd skill-router
npm ci
npm run typecheck
```

### 1. 准备配置

默认配置文件是 `~/.config/skill-router/config.jsonc`。也可以显式传 `--config` 或设置 `SKILL_ROUTER_CONFIG`。最小配置：

```jsonc
{
  "roots": [
    {
      "path": "~/.skills-manager/skills",
      "label": "central",
      "followSymlinks": true,
      "allowedSymlinkTargets": [
        "~/.matlab/agentic-toolkits/matlab/skills-catalog"
      ]
    }
  ]
}
```

没有 MATLAB 符号链接目标时，把 `allowedSymlinkTargets` 写成 `[]`。完整字段、默认值和多根目录示例见 [配置参考](docs/configuration.md)。

### 2. 自检

```powershell
node src/index.ts status --json
node src/index.ts status --check-hosts
node src/index.ts search "zotero 批量打标签" -k 5
node src/index.ts locate zotero-suite
```

`status` 报告索引数量与诊断；`status --check-hosts` 逐个检查配置根目录和符号链接目标是否能被当前用户读取。

### 3. 启动 HTTP daemon

前台运行（适合调试或 Task Scheduler 之外的手动启动）：

```powershell
node src/index.ts serve --config C:\Users\<you>\.config\skill-router\config.jsonc
```

后台运行、查询和停止：

```powershell
node src/index.ts daemon start --config C:\Users\<you>\.config\skill-router\config.jsonc
node src/index.ts daemon status
node src/index.ts daemon stop
node src/index.ts daemon restart --config C:\Users\<you>\.config\skill-router\config.jsonc
```

`daemon start` 会启动一个脱离终端的 `node src/index.ts serve ...` 进程，并轮询 `/health` 直到就绪；已在运行时直接返回。`daemon stop` 通过本地 `/control/stop`（Bearer token）优雅停止，不做 PID 强杀。`daemon status`、`daemon stop` 和 `install-skill` 不依赖有效配置。

daemon 的状态文件是 `~/.config/skill-router/daemon.json`（可用 `SKILL_ROUTER_STATE_DIR` 覆盖），包含 pid、host、port、control token、版本和启动时间；正常退出时会删除。

### 4. 安装 bootstrap skill

```powershell
node src/index.ts install-skill --host codex|agy|opencode|all [--force]
```

安装目标：

- Codex：`~/.codex/skills/skill-router/SKILL.md`
- Agy：`~/.gemini/config/skills/skill-router/SKILL.md`
- OpenCode：`~/.config/opencode/skills/skill-router/SKILL.md`

源文件是 `shared/skills/skill-router/SKILL.md`。目标已存在且内容相同会报告 `unchanged`；内容不同时默认拒绝覆盖，需要加 `--force`。命令只复制文件，不创建符号链接，也不修改宿主的 `AGENTS.md` / `GEMINI.md`；技能 description 和 MCP instructions 就是触发层。

### 5. 接入宿主

宿主通过 HTTP 远程 MCP 连接 daemon。Codex、Agy、OpenCode 的配置片段和 Agy headless 权限说明见 [宿主集成](docs/hosts.md)；需要随插件分发 bootstrap skill 或 hook 时，用 thin 插件模板（不打包）。

### 6. 开机自启（Task Scheduler）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-daemon.ps1 `
  -Config C:\Users\<you>\.config\skill-router\config.jsonc
```

脚本注册当前用户的计划任务 `skill-router-daemon`：AtLogOn 触发，登录后启动 `node <repo>/src/index.ts serve --config <config> --host 127.0.0.1 --port 47321`，任务在错过触发时补启动，失败后按 1 分钟间隔重试 3 次。创建 ONLOGON 计划任务需要管理员权限；请在提升权限的 PowerShell 中运行一次。卸载：

```powershell
Unregister-ScheduledTask -TaskName 'skill-router-daemon' -Confirm:$false
```

## 在宿主里怎么用

### CLI

```powershell
node src/index.ts mcp [--config <path>]               # stdio MCP（兼容旧宿主）
node src/index.ts serve [--host 127.0.0.1] [--port 47321]
node src/index.ts daemon start|status|stop|restart
node src/index.ts install-skill --host <codex|agy|opencode|all> [--force]
node src/index.ts search "<query>" [-k N] [--root <label>] [--json]
node src/index.ts locate <id> [--json]
node src/index.ts list [--json] [--root <label>] [--domain <name>] [--all]
node src/index.ts hint "<text>" [--json]
node src/index.ts hint --stdin-hook <codex|agy>
node src/index.ts status [--json] [--check-hosts]
```

退出码：`0` 成功，`1` 参数/daemon/install-skill 错误，`2` 配置/扫描/目录错误。日志写 stderr；`--json` 时 stdout 保持机器可读。详细参数、输出格式和 hook 协议见 [使用说明](docs/usage.md)。

### MCP 工具

- `search_skills`：按自然语言查询返回 `id`、`name`、完整 `description`、`path`、`domain`、`sizeBytes`、`score`
- `locate_skill`：按 id 返回完整 `description`、`path`、`baseDir`、`realPath`、`topLevelDirs` 等元数据

`search_skills` 结果直接携带完整 frontmatter description（不按字段长度截断）；当前对话已知的技能信息（id/description/path 或已加载的 `SKILL.md` 正文）直接复用，不重复调用 `search_skills`，已知 id 时用 `locate_skill`。两个工具都不返回 `body` 或文件正文，也不接受调用方传入的任意路径。完整契约、双协议行为和错误语义见 [MCP 协议与工具契约](docs/protocol.md)。

### 手动选择技能

底层技能不会进入宿主原生技能选择器；只有常驻的 `skill-router` bootstrap skill 会。手动使用底层技能的方式：

- OpenCode：加载 `@skill-router` 后让模型调用工具，或直接调用 direct 工具
- Agy：`/skill-router`，或直接调用 MCP 工具
- Codex：让模型调用 `search_skills` / `locate_skill`，可选 `UserPromptSubmit` hook 做提示

### 可选 hint hook

`hint --stdin-hook codex|agy` 用 stdin JSON 接收宿主 prompt，输出宿主需要的 JSON。hook 是可选增强；MCP 的 `instructions` 和工具描述才是基础触发器。接入方法见 [使用说明](docs/usage.md#宿主-hook-可选)。

## 可选：thin 宿主插件（不打包）

宿主的远程 HTTP MCP 不可用，或需要随插件分发 bootstrap skill / hook 时，可以用 thin 模板。仓库里的 `hosts/{codex,agy,opencode}` 只是占位模板，不含打包后的 server 或 plugin：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-hosts.ps1
# 或：npm run install:hosts
```

脚本把模板渲染到 `%LOCALAPPDATA%\skill-router\hosts`（默认，可用参数改路径）并打印各宿主的安装命令；它不修改任何宿主配置。

代价：thin 插件不是自包含分发。它要求本机保留仓库 checkout、Node.js 26+ 和 `npm ci` 后的 `node_modules`，只适用于本地 checkout；每个宿主各自启动一个 `node <repo>/src/index.ts mcp` stdio 进程。更新方式是 `git pull` 后重新 `npm ci`，再重新渲染并安装。

## rc.1 fallback

若连仓库 checkout 都不能保留，改用 `v0.1.0-rc.1` tag（commit `76ff668`）：该 tag 仍包含自包含的 `hosts/*` 插件包（含 `bin/server.mjs` 和打包后的 plugin），可直接安装。`dist/*` 是构建产物，不在该 tag 中；插件安装方式见该 tag 下的 `docs/hosts.md`。

## 文档

| 文档 | 内容 |
| --- | --- |
| [架构](docs/architecture.md) | 模块边界、path-only、触发层、安全不变量、非目标 |
| [检索](docs/search.md) | 索引范围、字段权重、评分、查询语义、评估 |
| [配置参考](docs/configuration.md) | 配置发现顺序、全部字段、默认值、示例 |
| [使用说明](docs/usage.md) | 安装、配置准备、CLI/MCP 使用、hook、权限、排错 |
| [宿主集成](docs/hosts.md) | HTTP MCP 配置、Codex / Agy / OpenCode / Magpie、thin 插件模板、rc.1 插件 fallback |
| [MCP 协议与工具契约](docs/protocol.md) | 工具 schema、双协议、结果与错误语义 |
| [开发与发布](docs/development.md) | 构建、测试、依赖、验收清单 |
| [ADR](docs/adr/README.md) | 已锁定的设计决策与理由 |
| [术语表](GLOSSARY.md) | description、summary、path-only、会话内已知技能复用等术语 |

设计约束见 [架构](docs/architecture.md)；决策背景见 [ADR](docs/adr/README.md)。

## 设计约束

- **path-only**：只返回路径和元数据，不读取 `references/`、`scripts/`、`assets/` 内容
- **不写宿主配置**：安装 bootstrap skill、授予权限都由用户手动完成
- **不注册原生技能根**：中央库不会作为宿主的 `skills` 目录被全量暴露
- **单一 daemon**：HTTP 模式由一个本地 daemon 服务所有宿主；stdio 保留为兼容路径
- **daemon 无 bundle**：Node 26 直接运行 TypeScript，依赖从 `node_modules` 解析；唯一可选的构建是 `npm run build:exe`

## 开发

```powershell
npm ci
npm test
npm run typecheck
```

daemon、HTTP MCP 和 install-skill 都直接运行 TypeScript，不需要构建；依赖从 `node_modules` 解析。唯一的可选构建是单文件 exe：`npm run build:exe`（约 110 MB）。

开发细节、依赖与发布检查见 [开发与发布](docs/development.md)。

## 许可证

MIT。`opencode-lazy-se` 的灵感来源、官方 MCP SDK 与 zod 的许可证文本见 [NOTICE](NOTICE)。
