# 0005 移除宿主插件包构建产物，保留 thin 模板

- 状态：accepted（supersedes [0004](0004-config-template.md) 的 build-hosts 与模板路径部分）
- 日期：2026-12

## 背景

rc.1 为 Codex、Agy、OpenCode 提交了自包含插件包：`hosts/*` 内带 `bin/server.mjs` 和打包后的 `plugin.js`，由 `scripts/build-hosts.ts` 生成，并配合各宿主包内的 `config.jsonc` 分发。daemon 改为本地 HTTP MCP 后，这些打包产物成为并行的维护负担：每次源码变更都要重新构建并提交三套 bundle，配置模板和个人配置也混在同一个目录里。

## 决策

- 移除 `bin/server.mjs` 和打包后的 `plugin.js`；不再保留 `scripts/build-hosts.ts`。
- `hosts/{codex,agy,opencode}` 保留为 thin 模板：manifest、`skills/`、hooks 和 `plugin.js` 含 `{{SKILL_ROUTER_REPO}}` / `{{SKILL_ROUTER_CONFIG}}` / `{{SKILL_ROUTER_IMPORT}}` 占位符。
- 新增 `scripts/install-hosts.ps1`：把模板渲染到 `%LOCALAPPDATA%\skill-router\hosts`（默认），并打印各宿主的安装命令；不修改宿主配置。不再提供 `hosts/*/config.jsonc`。
- MCP 命令指向 `node <repo>/src/index.ts mcp`；配置来自 `~/.config/skill-router/config.jsonc`（或 `SKILL_ROUTER_CONFIG` / `-Config`）。
- `src/hosts/opencode.ts` 保留为 OpenCode 进程内插件源码，由渲染后的 `plugin.js` 以 file URL 导入。
- 公共配置模板移到 `shared/config.template.jsonc`。
- 保留可选单文件 exe：`npm run build:exe`。
- 自包含回滚使用 `v0.1.0-rc.1` tag（commit `76ff668`）：该 tag 的 `hosts/*` 仍含已打包的 server/plugin。`dist/*` 是构建产物，不在该 tag 中。

## 后果

- 不再有自包含分发；thin 插件要求本机有仓库 checkout、Node.js 26+ 和 `npm ci` 后的 `node_modules`，只适用于本地安装。
- 每个使用 thin 插件的宿主启动独立的 stdio MCP 进程；HTTP daemon 仍是共享路径。
- 更新方式是 `git pull` + `npm ci` 后重新运行 `scripts/install-hosts.ps1` 并重新安装。
- 本 ADR 取代 0004 中与 `scripts/build-hosts.ts` 和 `hosts/config.template.jsonc` 相关的决定；0004 的“个人配置不入库”原则继续有效。

## 备选方案

- 保留完整 bundle：被拒；需要同时维护三套构建产物和 Bun 构建，源码与 bundle 容易漂移。
- 完全移除宿主插件：被拒；用户仍需要随插件分发的 bootstrap skill、hook 和工具入口。
