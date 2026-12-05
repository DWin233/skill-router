# 宿主集成

skill-router 有两种接入方式：推荐的本地 HTTP MCP daemon，以及冻结的 rc.1 自包含插件包。daemon 由 Node.js 26 直接运行 `src/index.ts`，不需要构建；`hosts/*` 和 `dist/hosts/*` 保留为无法使用 HTTP MCP 或需要回滚时的 fallback。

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
    "skill-router": {
      "type": "remote",
      "url": "http://127.0.0.1:47321/mcp",
      "enabled": true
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

## 冻结的 rc.1 插件包（fallback）

以下插件包与 daemon 是两条独立路径：daemon 不读取它们，也不需要 `npm run build` / `npm run build:hosts`。

skill-router 提供三端自包含插件包和一个本地 Codex marketplace。每个 `hosts/<name>` 目录和 `dist/hosts/<name>` 都带同一份配置、一个 `skill-router` bootstrap skill 和打包后的 server/plugin；OpenCode 版本在进程内直接嵌入 catalog，不启动 MCP 子进程。

这些包都不会把中央技能库注册为宿主原生 skills root，构建过程也不会修改任何宿主配置。

## 生成宿主包

```powershell
npm run build:hosts
```

输出：

```text
hosts/codex/                  plugin.json + mcp.json + hooks/ + bin/server.mjs + config.jsonc + skills/
hosts/agy/                    plugin.json + mcp_config.json + hooks.json + bin/server.mjs + config.jsonc + skills/
hosts/opencode/               package.json + plugin.js + config.jsonc + skills/
dist/hosts/codex/             自包含副本
dist/hosts/agy/               自包含副本
dist/hosts/opencode/          自包含副本
dist/hosts/codex-marketplace/ .agents/plugins/marketplace.json + plugins/skill-router/
```

构建会把 server/plugin 直接写进 `hosts/<name>`，再组装 `dist/hosts/<name>`。因此 `hosts/<name>` 可以直接作为宿主安装源；从 GitHub tag 安装 Agy 插件时也依赖这些已提交的构建产物。

每个包内的 `config.jsonc` 默认是首次运行模板。宿主设置 `PLUGIN_DATA` 后，server 会把它复制到 `<PLUGIN_DATA>/config.jsonc`，之后使用该文件；`SKILL_ROUTER_CONFIG` 仍可覆盖。Agy 的 `mcp_config.json` 显式设置 `SKILL_ROUTER_CONFIG=${PLUGIN_ROOT}/config.jsonc`，因此 Agy 直接使用包内配置；要修改配置，编辑包内 `config.jsonc` 或在宿主中覆盖该环境变量。OpenCode 插件使用包内配置或 `SKILL_ROUTER_CONFIG`，不读取 `PLUGIN_DATA`。

## Codex

```powershell
codex plugin marketplace add C:\path\to\skill-router\dist\hosts\codex-marketplace
codex plugin add skill-router@skill-router-local
```

注意事项：

- 安装后的插件从 Codex 缓存加载；重新构建后需要再次执行 `codex plugin add`。
- `UserPromptSubmit` hook 需要在 `/hooks`（或 Settings → Hooks）里手工信任一次；未信任的 hook 只会被列出，不会执行。
- 用 `/mcp` 验证插件提供的 server；`codex mcp list` 不会列出插件内的 server。
- 只读沙箱模式本身已允许读取配置的两个目录，插件 MCP server 运行在沙箱之外。

MCP server 名称为 `skill-router`，工具是 `search_skills` 和 `locate_skill`。

## Agy

```powershell
# 本地构建产物
agy plugin validate --strict dist\hosts\agy
agy plugin install dist\hosts\agy

# 或从 GitHub 的插件子目录安装（仓库内 hosts/agy 已自包含；正式发版后把 main 换成 tag）
agy plugin install https://github.com/DWin233/skill-router/tree/main/hosts/agy
```

注意事项：

- `mcp_config.json` 把 server 暴露为 `router`，工具命名空间是 `skill-router_router`，两个工具都设为 eager。
- `hosts/agy` 现在带 `bin/server.mjs`、`config.jsonc` 和 `skills/skill-router/SKILL.md`。从旧 tag 安装过的插件如果缺 `bin/`，重新安装到新 tag。
- 需要在 `~/.gemini/config/config.json` 中为配置根目录和符号链接目标授予读权限。
- 不要使用 `--add-dir`，也不要把中央库写进 `~/.gemini/config/skills.json`。
- 重新构建后重新执行 `agy plugin install`。

插件同时提供 `/skill-router` bootstrap skill 和 `PreInvocation` 首轮提示 hook；不再附带 always-on rules，触发由 skill description、eager tool descriptions、MCP instructions 和首轮 hint 负责。

## OpenCode

插件包名是 `skill-router`，默认导出 `{ id: "skill-router", setup }`。把插件目录加入 `plugins`：

```jsonc
{
  "plugins": ["C:/path/to/skill-router/hosts/opencode"]
}
```

`hosts/opencode` 和 `dist/hosts/opencode` 都可直接加载，两者都包含 `plugin.js`、`config.jsonc` 和 `skills/`。`opencode plugin add` 只接受 npm/Git 包，不接受本地目录；本地目录直接写进 `plugins`。也可以把整个目录放到 `.opencode/plugins/skill-router/`（项目）或 `~/.config/opencode/plugins/skill-router/`（全局），由 OpenCode 自动发现。

插件注册内容：

- 把 `search_skills` / `locate_skill` 注册为 direct 工具（`codemode: false`）
- 嵌入一个 `skill-router` bootstrap skill
- 在每轮 prompt 末尾追加最多 2 行提示（`hint.limit` 运行时上限为 2）
- 设置 `SKILL_ROUTER_HINT=0` 可以关闭 prompt hook

验证：

```powershell
opencode api GET /api/plugin
opencode api GET /api/skill
```

插件激活是异步的，首次启动可能需要几秒。先在 `/api/plugin` 看到 `skill-router` 且 `state.status` 为 `active`，再检查 `/api/skill` 是否出现 `skill-router`。预期只新增一个 skill 和两个工具，不会因中央库大小产生逐技能增长。配置改动会热重载；如果替换了本地插件文件，使用 `/reload` 或 `opencode service restart`。

如果不用 OpenCode 插件，而是直接接 MCP server，可配置：

```jsonc
{
  "mcp": {
    "servers": {
      "skill-router": {
        "type": "local",
        "command": ["node", "C:/path/to/skill-router/dist/server.mjs", "mcp", "--config", "C:/path/to/config.jsonc"],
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

宿主插件包验收通过后，库命令是：

```powershell
magpie library mcp add skill-router "node" "C:\path\to\skill-router\dist\server.mjs" "mcp" "--config" "C:\Users\<you>\.config\skill-router\config.jsonc" agents=codex,agy,opencode idle=300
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
node dist/server.mjs status --check-hosts --config C:\path\to\config.jsonc
```

输出 `ok` / `denied` / `missing`，不会修改任何宿主配置。

## 重装与缓存

- **Codex**：`codex plugin add skill-router@skill-router-local` 重新安装；hook 需要重新信任
- **Agy**：`agy plugin install dist\hosts\agy` 或重新安装新 tag 的 `hosts/agy`；旧安装缺 `bin/` 时必须重装
- **OpenCode**：重新构建 `hosts/opencode`；配置会热重载，本地插件文件替换后用 `/reload` 或 `opencode service restart`
- **MCP 直连**：确认宿主配置指向最新的 `dist/server.mjs`

## 验证清单

```powershell
npm run build:hosts
node dist/server.mjs status --check-hosts --config C:\path\to\config.jsonc
```

- Codex：`/mcp` 看到 `skill-router`；调用 `search_skills` 返回路径
- Agy：`agy plugin list` 看到 `skill-router`；调用 `skill-router_router` 工具返回路径
- OpenCode：`/api/plugin` 看到 `skill-router` 为 `active`，`/api/skill` 出现 `skill-router`；`protocol` 三种模式可连接
