# 宿主集成

skill-router 提供三端自包含插件包和一个本地 Codex marketplace。每个包都带同一份配置、一个 `skill-router` bootstrap skill 和打包后的 Node server；OpenCode 版本在进程内直接嵌入 catalog，不启动 MCP 子进程。

这些包都不会把中央技能库注册为宿主原生 skills root，构建过程也不会修改任何宿主配置。

## 生成宿主包

```powershell
npm run build:hosts
```

输出：

```text
dist/hosts/codex/              plugin.json + mcp.json + hooks/hooks.json + bin/server.mjs + skills/
dist/hosts/agy/                plugin.json + mcp_config.json + hooks.json + rules/ + bin/server.mjs + skills/
dist/hosts/opencode/           package.json + dist/plugin.js + skills/
dist/hosts/codex-marketplace/  .agents/plugins/marketplace.json + plugins/skill-router/
```

每个包内的 `config.jsonc` 只是首次运行模板。宿主设置 `PLUGIN_DATA` 后，server 会把它复制到 `<PLUGIN_DATA>/config.jsonc`，之后使用该文件；`SKILL_ROUTER_CONFIG` 仍可覆盖。OpenCode 插件使用包内配置或 `SKILL_ROUTER_CONFIG`，不读取 `PLUGIN_DATA`。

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
agy plugin validate --strict dist\hosts\agy
agy plugin install dist\hosts\agy
```

注意事项：

- `mcp_config.json` 把 server 暴露为 `skill-router_router`，两个工具都设为 eager。
- 需要在 `~/.gemini/config/config.json` 中为配置根目录和符号链接目标授予读权限。
- 不要使用 `--add-dir`，也不要把中央库写进 `~/.gemini/config/skills.json`。
- 重新构建后重新执行 `agy plugin install`。

插件同时提供 `/skill-router` bootstrap skill、`PreInvocation` 首轮提示 hook 和 `AGENTS.md` 规则。

## OpenCode

把包目录加入 `plugins`：

```jsonc
{
  "plugins": ["C:/path/to/skill-router/dist/hosts/opencode"]
}
```

插件默认导出 `{ id: "skill-router", setup }`：

- 把 `search_skills` / `locate_skill` 注册为 direct 工具（`codemode: false`）
- 嵌入一个 `skill-router` bootstrap skill
- 在每轮 prompt 末尾追加最多 2 行提示（`hint.limit` 运行时上限为 2）
- 设置 `SKILL_ROUTER_HINT=0` 可以关闭 prompt hook

验证：

```powershell
opencode api GET /api/plugin
opencode api GET /api/skill
```

预期只新增一个 skill 和两个工具，不会因中央库大小产生逐技能增长。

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
- **Agy**：`agy plugin install dist\hosts\agy` 覆盖安装
- **OpenCode**：重新构建插件目录；如果宿主缓存了旧插件，重启 OpenCode
- **MCP 直连**：确认宿主配置指向最新的 `dist/server.mjs`

## 验证清单

```powershell
npm run build:hosts
node dist/server.mjs status --check-hosts --config C:\path\to\config.jsonc
```

- Codex：`/mcp` 看到 `skill-router`；调用 `search_skills` 返回路径
- Agy：`agy plugin list` 看到 `skill-router`；调用 `skill-router_router` 工具返回路径
- OpenCode：`/api/plugin`、`/api/skill` 只新增一个 skill 和两个工具；`protocol` 三种模式可连接
