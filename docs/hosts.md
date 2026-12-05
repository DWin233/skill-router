# 宿主集成

skill-router 有三种接入方式：推荐的本地 HTTP MCP daemon、thin 宿主插件（不打包），以及 rc.1 的自包含插件 fallback。daemon 由 Node.js 26 直接运行 `src/index.ts`，不需要构建。

## HTTP MCP daemon（推荐）

daemon 默认监听 `http://127.0.0.1:47321`，MCP 端点是 `/mcp`，健康检查是 `/health`。先启动 daemon 并安装 bootstrap skill：

```powershell
node src/index.ts daemon start --config C:\Users\<you>\.config\skill-router\config.jsonc
node src/index.ts daemon status
node src/index.ts install-skill --host all
```

然后用各宿主的远程 MCP 配置连接。字段名以宿主当前版本为准。

### Codex

`~/.codex/config.toml`：

```toml
[mcp_servers.skill-router]
url = "http://127.0.0.1:47321/mcp"
```

### Agy

`~/.gemini/config/mcp_config.json`（或宿主当前使用的 MCP 配置文件）：

```jsonc
{
  "mcpServers": {
    "skill-router": {
      "serverUrl": "http://127.0.0.1:47321/mcp"
    }
  }
}
```

Agy headless / 非交互会话不会继承交互式 MCP 授权。需要给主 Agent 或 subagent 授予 MCP 权限（`inheritMcp` / `EnableMCPTools`），否则工具调用会被拒绝；也可以由父 Agent 把下游技能路径直接写进 prompt。

### OpenCode

`opencode.json`：

```jsonc
{
  "mcp": {
    "servers": {
      "skill-router": {
        "type": "remote",
        "url": "http://127.0.0.1:47321/mcp",
        "enabled": true
      }
    }
  }
}
```

验证：

```powershell
Invoke-RestMethod http://127.0.0.1:47321/health
```

`/health` 返回 `ok`、`service`、`version`、`pid`、`indexed`、`entries`。宿主侧调用 `search_skills` 应返回绝对路径。

daemon 默认只绑定 `127.0.0.1`，Host/Origin 校验只允许 localhost 类来源；`/control/stop` 需要 `daemon.json` 中的 Bearer token。不要把端口暴露到局域网。

## thin 插件（不打包）

宿主的远程 HTTP MCP 不可用，或需要随插件分发 bootstrap skill / hook 时，用 thin 模板。仓库里的 `hosts/{codex,agy,opencode}` 只是占位模板：manifest、`skills/`、hooks 和 `plugin.js` 用 `{{SKILL_ROUTER_REPO}}` / `{{SKILL_ROUTER_CONFIG}}` / `{{SKILL_ROUTER_IMPORT}}` 占位符，不含 `bin/server.mjs` 或打包后的 plugin。

先确保 `~/.config/skill-router/config.jsonc` 存在（或准备 `-Config` 指定的文件），再渲染模板：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-hosts.ps1
# 或：npm run install:hosts
# 可选：-Host codex|agy|opencode|all、-OutDir <path>、-Config <path>
```

默认输出到 `%LOCALAPPDATA%\skill-router\hosts`；脚本不修改任何宿主配置，会打印各宿主的确切接入位置。

- MCP 命令是 `node <repo>/src/index.ts mcp`，配置由 `SKILL_ROUTER_CONFIG` 指向 `~/.config/skill-router/config.jsonc`（或 `-Config` 指定的文件）。
- 要求本机保留仓库 checkout、Node.js 26+ 和 `npm ci` 后的 `node_modules`；每个宿主启动独立的 stdio 进程，不是自包含分发。
- 更新：`git pull` + `npm ci` 后重新运行 `install-hosts.ps1`，再按下面重新安装。

### Codex

```powershell
codex plugin marketplace add $env:LOCALAPPDATA\skill-router\hosts\codex-marketplace
codex plugin add skill-router@skill-router-local
```

也可以把渲染后的 `...\hosts\codex` 复制进 Codex 插件目录。`UserPromptSubmit` hook 需要在 `/hooks`（或 Settings → Hooks）里手工信任一次；未信任的 hook 只会被列出。

### Agy

```powershell
agy plugin validate --strict $env:LOCALAPPDATA\skill-router\hosts\agy
agy plugin install $env:LOCALAPPDATA\skill-router\hosts\agy
```

或按脚本输出，把渲染后的 `mcp_config.json` 和 `hooks.json` 合并进宿主插件目录。`mcp_config.json` 把 server 暴露为 `router`，工具命名空间是 `skill-router_router`，两个工具都设为 eager。

### OpenCode

把渲染后的目录加入 `plugins`：

```jsonc
{
  "plugins": ["C:/Users/<you>/AppData/Local/skill-router/hosts/opencode"]
}
```

`plugin.js` 只是 loader：`{{SKILL_ROUTER_IMPORT}}` 会渲染成仓库里 `src/hosts/opencode.ts` 的 file URL。插件在进程内直接消费 catalog，不启动 MCP 子进程。

## rc.1 fallback

`v0.1.0-rc.1` tag（commit `76ff668`）包含自包含的 `hosts/{codex,agy,opencode}` 插件包（带 `bin/server.mjs` 和打包后的 plugin），供无法保留仓库 checkout 或回滚场景使用。`dist/*` 是构建产物，不在该 tag 中。安装步骤见该 tag 下的 `docs/hosts.md`：

<https://github.com/DWin233/skill-router/tree/v0.1.0-rc.1>

## stdio MCP（可选）

宿主只支持本地 stdio MCP 时，可以直接启动 `node src/index.ts mcp`：

```jsonc
{
  "mcp": {
    "servers": {
      "skill-router": {
        "type": "local",
        "command": ["node", "C:/path/to/skill-router/src/index.ts", "mcp", "--config", "C:/path/to/config.jsonc"],
        "protocol": "auto"
      }
    }
  }
}
```

`protocol` 取值：

- `auto`（默认）：先用 `server/discover` 探测 `2026-07-28`，失败回退 legacy
- `legacy`：直接 `initialize`，最高 2025-11-25
- `2026-07-28`：固定现代协议，服务端不支持则连接失败

## Magpie

Magpie 的库命令是：

```powershell
magpie library mcp add skill-router "node" "C:\path\to\skill-router\src\index.ts" "mcp" "--config" "C:\Users\<you>\.config\skill-router\config.jsonc" agents=codex,agy,opencode idle=300
```

本仓库不会执行该命令，也不会修改 `~/.config/magpie/library.json`。

## 手动选择技能

中央库不会出现在宿主原生技能选择器里，只有 `skill-router` bootstrap skill 会。

- **OpenCode**：`@skill-router` 加载 bootstrap skill；或直接调用 `search_skills` / `locate_skill` direct 工具
- **Agy**：`/skill-router`；或调用 `skill-router_router` 下的 MCP 工具
- **Codex**：让模型调用 `search_skills` / `locate_skill`
- **任意宿主**：CLI `search` / `locate` 拿路径，再读取 `SKILL.md`

底层技能不会进入原生列表是设计选择，避免首轮 token 随技能数量膨胀。

## 技能调用技能

skill-router 是 path-only 路由器，不会在服务端执行或嵌套调用 skill。`SKILL.md` 里要求“调用另一个 skill”时，实际流程是：

1. 用 `locate_skill(id)` 或 `search_skills(query)` 解析目标
2. 用宿主原生 read 工具读取返回的 `SKILL.md`
3. 按该文件继续执行

宿主差异：

- **Codex**：没有通用 `Skill` 工具；只能按路径读取，或由用户显式触发。`disable-model-invocation: true` 的技能是 `manualOnly`，不会被模型自动触发。
- **Agy**：主 Agent 可直接调用 `skill-router_router` 下的 MCP 工具；subagent 需要 MCP 权限（`inheritMcp` / `EnableMCPTools`），或由父 Agent 把下游路径写进 prompt。
- **OpenCode**：直接调用 `search_skills` / `locate_skill`，或加载 `skill-router` bootstrap skill 后按同一流程。

因此，“skill 调用 skill”是 Agent 逐级定位和读取，不是 skill-router 在服务端自动嵌套执行。

## 权限

宿主需要能读取：

- 每个 `roots[].path`
- 每个 `allowedSymlinkTargets`

例如：

- `C:\Users\<you>\.skills-manager\skills`
- `C:\Users\<you>\.matlab\agentic-toolkits\matlab\skills-catalog`

接入前运行：

```powershell
node src/index.ts status --check-hosts --config C:\path\to\config.jsonc
```

输出 `ok` / `denied` / `missing`，不会修改任何宿主配置。

## 验证清单

```powershell
node src/index.ts daemon start --config C:\path\to\config.jsonc
Invoke-RestMethod http://127.0.0.1:47321/health
node src/index.ts status --check-hosts --config C:\path\to\config.jsonc
```

- Codex / Agy / OpenCode：按上面的 HTTP MCP 配置连接 `/mcp`；调用 `search_skills` 返回绝对路径
- OpenCode：`protocol` 三种模式（`2026-07-28` / `auto` / `legacy`）都可连接
- stdio MCP：`node src/index.ts mcp` 三种模式都报告 `connected`
