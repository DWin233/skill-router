# Skill Router

面向编码代理的 path-only 本地技能路由器。它索引本地 `SKILL.md` 文件，只返回绝对路径，不返回文件正文；正文由宿主用自己的文件工具读取。

- 2 个只读 MCP 工具：`search_skills`、`locate_skill`
- CLI：`mcp`、`search`、`locate`、`hint`、`status`
- 单文件分发：官方 MCP TypeScript SDK v2 在构建期被打包进 `dist/server.mjs`，运行时不需要 `node_modules`
- MCP stdio，双协议栈：现代 `2026-07-28`（`server/discover` + 每请求 `_meta`）与 legacy `<= 2025-11-25`（`initialize` 握手），见 [MCP 协议版本](#mcp-协议版本)

## 快速开始

```powershell
cd C:\path\to\skill-router
npm install
npm test
npm run typecheck
npm run build          # dist/server.mjs（需要 Bun）
npm run build:hosts    # dist/hosts/{codex,agy,opencode}
```

`npm run build` 使用 Bun（`bun build --target=node`）。不想构建时，也可以直接使用仓库中已有的 `dist/server.mjs`。

可选单文件构建（Bun）：

```powershell
bun run build:mcp      # dist/server.mjs
bun run build:exe      # dist/skill-router.exe（约 110 MB，仅用于没有 Node 26 的机器）
```

## 配置

默认查找顺序：`--config <path>` > `SKILL_ROUTER_CONFIG` > `<PLUGIN_DATA>/config.jsonc`（宿主插件）> `~/.config/skill-router/config.jsonc`。设置了 `PLUGIN_DATA` 时以 `<PLUGIN_DATA>/config.jsonc` 为准，不会回退到 home 默认路径。找不到配置会返回 `CONFIG_ERROR`；路由器不会猜测用户目录。

```jsonc
{
  "roots": [
    {
      "path": "C:/Users/<you>/.skills-manager/skills",
      "label": "central",
      "followSymlinks": true,
      "allowedSymlinkTargets": [
        "C:/Users/<you>/.matlab/agentic-toolkits/matlab/skills-catalog"
      ]
    }
  ],
  "exclude": ["grill-with-docs", "handoff", "implement-spec"],
  "search": { "defaultLimit": 5, "maxLimit": 15, "maxSummaryChars": 240, "minScore": 1.5 },
  "index": {
    "bodyPrefixChars": 2048,
    "maxPrefixLines": 40,
    "maxHeadings": 6,
    "maxTriggerClauses": 12,
    "maxDescriptionChars": 2400,
    "locateDescriptionChars": 2400
  },
  "rules": {
    "zotero-suite": ["zotero", "文献", "论文", "标签"]
  },
  "aliases": [["文献", "论文", "paper", "zotero", "citation"]],
  "limits": {
    "maxDepth": 4,
    "maxSkills": 2000,
    "maxSkillBytes": 131072,
    "maxFrontmatterBytes": 8192,
    "refreshTtlMs": 30000
  },
  "hint": {
    "enabled": true,
    "limit": 2,
    "minScore": 4.0,
    "minCoverage": 0.5,
    "minQueryChars": 8,
    "minQueryTerms": 2,
    "maxSummaryChars": 80,
    "earlyExit": true
  }
}
```

`exclude` 的条目是技能 id。被排除的技能不会出现在普通搜索结果或领域分组里，但 `locate_skill` 仍能解析它们，显式 `@id` 查询也仍可返回。`hint` 永远不会推荐 `disable-model-invocation: true` 的技能。

## MCP

```powershell
node dist/server.mjs mcp --config C:\path\to\config.jsonc
# 不写子命令时默认也是 mcp：
node dist/server.mjs --config C:\path\to\config.jsonc
```

`initialize` 返回的 `instructions` 会提示模型先调用 `search_skills`，再用自己的原生读取工具打开返回的路径。工具带有注解 `readOnlyHint`、`idempotentHint`、`destructiveHint: false`、`openWorldHint: false`。

`search_skills` 返回：

```json
{
  "totalIndexed": 201,
  "returned": 1,
  "results": [
    {
      "id": "zotero-suite",
      "name": "zotero-suite",
      "summary": "...",
      "path": "C:/.../zotero-suite/SKILL.md",
      "domain": "general",
      "sizeBytes": 5321,
      "score": 12.34
    }
  ]
}
```

`locate_skill` 返回 `id`、`name`、`version`、完整 `description`、`path`、`baseDir`、符号链接情况下的 `realPath`/`realBaseDir`、`sizeBytes`、`topLevelDirs`（只做一层 `readdir`，绝不递归）、`domain`、`manualOnly` 和 `root`。

两个工具都不会返回 `body`、文件正文、递归文件列表，也不会读取调用方传入的任意路径。

### MCP 协议版本

服务端基于官方 MCP TypeScript SDK v2（`McpServer` + `serveStdio`），在同一个 stdio 进程里支持两代协议，工具实现完全共用；每条连接固定一种协议代际：

- **现代 `2026-07-28`**：无握手、无会话。包括 `server/discover` 在内的每个现代请求都在 `params._meta` 中声明 `io.modelcontextprotocol/protocolVersion` 和 `io.modelcontextprotocol/clientCapabilities`；客户端首包通常是 `server/discover`，服务端返回 `supportedVersions`、`capabilities`、`ttlMs`、`cacheScope`，`serverInfo` 放在结果的 `_meta` 中。`tools/list` 带 `ttlMs` 与 `cacheScope`，现代结果带 `resultType: "complete"`。
- **legacy `<= 2025-11-25`**：`initialize` 握手用于版本协商；未知版本回落到 `2025-11-25`。SDK 不强制“先 initialize 才能调用工具”的门禁，也兼容只带 `protocolVersion`、缺少 `capabilities` / `clientInfo` 的旧式握手。

`server/discover.supportedVersions` 只列服务端能按现代语义处理的版本（当前只有 `2026-07-28`）；legacy 版本通过 `initialize` 协商。现代请求声明的版本不受支持时返回 `-32022`，错误 `data` 同时给出 `supported` 和 `requested`，便于客户端重试；缺少 `clientCapabilities` 返回 `-32602`。现代协议已移除 `ping`，现代请求上下文中的 `ping` 返回 `-32601`。

工具参数由 zod strict schema 校验。校验失败、`CatalogError` 和其他工具执行异常都按 SDK 约定返回 `isError` 工具结果（不是 JSON-RPC 错误）；未知工具返回 `-32602`。非法 JSON / JSON-RPC 帧由 SDK 的 stdio transport 静默丢弃，不再返回 `-32700` / `-32600`；单行超过 1 MB 时 transport 关闭连接并让进程退出。

OpenCode 的 `protocol` 有三种取值：`auto`（默认，先用 `server/discover` 探测 `2026-07-28`，失败回退 legacy）、`legacy`（直接 `initialize`）、`2026-07-28`（固定现代协议，不支持则连接失败）。三种模式均已用真实 OpenCode 完成连接验证（均报告 `connected`）；Codex 0.169 与 Agy 1.5.24 也已通过真实客户端调用 `search_skills` 并拿到技能路径。

## CLI

```text
skill-router mcp [--config <path>]
skill-router search "<query>" [-k N] [--root <label>] [--json]
skill-router locate <id> [--json]
skill-router hint "<text>" [--json]
skill-router hint --stdin-hook <codex|agy> [--json]
skill-router status [--json] [--check-hosts]
```

- `search`：`summary` 最长 240 字；`limit` 会被限制在 1..15。
- `hint`：双重门控 `score >= 4.0 && coverage >= 0.50`，最多 2 条，摘要最长 80 字。文本输出每条一行：`[skill-router] <id> may apply — <summary> — <path>`。没有命中时不输出，退出码 0。
- `hint --json`：`{"hits":[{"id","summary","path","score","coverage"}]}`。
- `hint --stdin-hook` 采用 fail-open：配置/扫描错误时退出 0 且不输出；超长输入对 Codex 同样静默，对 Agy 返回空的 `injectSteps`。坏掉的 hook 不会阻断用户提问。非法的 `--stdin-hook` 取值仍然是正常的退出码 1。
- `hint` 早退（发生在任何扫描之前）：文本短于 8 字、`/` 命令、纯寒暄或确认。
- `status --check-hosts`：逐个报告配置根目录和符号链接目标是 `ok`、`denied` 还是 `missing`，不会修改宿主配置。
- 退出码：`0` 成功，`1` 参数错误，`2` 配置或扫描错误。日志写 stderr；`--json` 保持 stdout 为机器可读格式。

### 宿主 hook（可选）

一律使用 stdin JSON，禁止在命令行拼接 `"$PROMPT"`。

Codex `UserPromptSubmit`：

```powershell
node dist/server.mjs hint --stdin-hook codex --config C:\path\to\config.jsonc
```

Codex 路径输出 `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}`。如果直接输出以 `[` 开头的裸文本，Codex 会把它当作无效 JSON，整个 hook 会被判定失败。

Agy `PreInvocation`：路由器读取 `lastUserInput` 和 `invocationNum`，只在首轮注入（`invocationNum === 0`，计数器从 0 开始），输出 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`。

```powershell
node dist/server.mjs hint --stdin-hook agy --config C:\path\to\config.jsonc
```

hook 不是必需的：MCP 的 `instructions` 和工具描述才是基础触发器。hook 只是可选增强，上线前应测量它对 Prompt Cache 的影响。

## 权限

宿主需要能读取逻辑根目录以及每个符号链接目标，例如：

- `C:\Users\<you>\.skills-manager\skills`
- `C:\Users\<you>\.matlab\agentic-toolkits\matlab\skills-catalog`

路由器不会把这些目录注册为宿主原生技能根，不会修改宿主配置，也不会读取 `references/`、`scripts/` 或资源文件的内容。

## 宿主插件包（Phase 3）

`npm run build:hosts` 会生成三个自包含的插件包和一个本地 Codex marketplace。每个包都带同一份配置、同一个 bootstrap skill 和打包后的 Node server（OpenCode 版本在进程内直接嵌入 catalog）。它们都不会把中央库注册为原生技能根，构建过程也不会改动任何宿主配置。

```text
dist/hosts/codex/     plugin.json + mcp.json + hooks/hooks.json + bin/server.mjs + skills/
dist/hosts/agy/       plugin.json + mcp_config.json + hooks.json + rules/ + bin/server.mjs + skills/
dist/hosts/opencode/  package.json + dist/plugin.js + skills/
dist/hosts/codex-marketplace/  .agents/plugins/marketplace.json + plugins/skill-router/
```

每个包都带一份 `config.jsonc`，但它只是首次运行的种子模板：当 `<PLUGIN_DATA>/config.jsonc` 不存在时，server 会把包内模板复制到该位置，之后以 `<PLUGIN_DATA>/config.jsonc` 为准；`SKILL_ROUTER_CONFIG` 仍可覆盖它。OpenCode 插件仍使用包内配置（或 `SKILL_ROUTER_CONFIG`），不读取 `PLUGIN_DATA`。

### Codex

```powershell
codex plugin marketplace add C:\path\to\skill-router\dist\hosts\codex-marketplace
codex plugin add skill-router@skill-router-local
```

安装后的插件从 Codex 缓存加载；重新构建后需要再次执行 `codex plugin add`。`UserPromptSubmit` hook 需要在 `/hooks`（或 Settings → Hooks）里手工信任一次；未信任的 hook 只会被列出，不会执行。用 `/mcp` 验证插件提供的 server（`codex mcp list` 不会列出插件内的 server）。只读沙箱模式本身已允许读取两个目录，而插件 MCP server 运行在沙箱之外。

### Agy

```powershell
agy plugin validate --strict dist\hosts\agy
agy plugin install dist\hosts\agy
```

`mcp_config.json` 把 server 暴露为 `skill-router_router`，两个工具都设为 eager。需要在 `~/.gemini/config/config.json` 中为两个目录授予读权限（见“权限”）。不要使用 `--add-dir`，也不要把中央库写进 `~/.gemini/config/skills.json`。

### OpenCode V2

把包目录加入 `plugins`：

```jsonc
{ "plugins": ["C:/path/to/skill-router/dist/hosts/opencode"] }
```

插件默认导出 `{ id: "skill-router", setup }`，把 `search_skills`/`locate_skill` 注册为 direct 工具（`codemode: false`），嵌入一个 skill，并在每轮 prompt 末尾追加最多两行提示（受配置 `limit` 约束）。设置 `SKILL_ROUTER_HINT=0` 可以关闭 prompt hook。用 `opencode api GET /api/plugin` 和 `/api/skill` 验证：只新增一个 skill 和两个工具，不会因中央库大小产生逐技能增长。

### Magpie（Phase 4，尚未执行）

宿主插件包验收通过后，库命令是：

```powershell
magpie library mcp add skill-router "node" "C:\path\to\skill-router\dist\server.mjs" "mcp" "--config" "C:\Users\<you>\.config\skill-router\config.jsonc" agents=codex,agy,opencode idle=300
```

本仓库不会执行该命令，也不会修改 `~/.config/magpie/library.json`。

## 测试与验收

```powershell
npm test
npm run typecheck
npm run build
node dist/server.mjs status --json
node dist/server.mjs status --check-hosts
node dist/server.mjs search "zotero 批量打标签" -k 5 --json
node dist/server.mjs locate zotero-suite --json
node dist/server.mjs hint "帮我给文献批量打标签"
node dist/server.mjs hint "今天天气怎么样"
```

真实库验收使用不变量而不是固定数量：`indexed === scanned - excluded`、diagnostics 只允许 `broken-symlink`、关键技能存在、逻辑路径和真实路径都存在。完整契约见 `PLAN.md`。

## 目录结构

```text
src/core/       config、frontmatter、scanner、security、text/rank、catalog
src/adapters/   MCP stdio server、CLI
src/index.ts    入口（无参数/mcp -> MCP，否则 CLI）
hosts/          Phase 3 宿主清单与 OpenCode 插件源码
scripts/        build-hosts.ts
shared/skills/  bootstrap skill 源文件
tests/          node --test 测试
```

## 许可证

MIT。`opencode-lazy-se` 的灵感来源与署名见 `NOTICE`。
