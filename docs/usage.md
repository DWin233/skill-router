# 使用说明

本文覆盖从零开始使用 skill-router 的完整流程：准备配置、CLI 自检、MCP 接入、宿主内手动选择、可选 hint hook 和排错。配置字段细节见 [配置参考](configuration.md)，宿主接入见 [宿主集成](hosts.md)，协议与工具返回结构见 [MCP 协议与工具契约](protocol.md)。

## 前置条件

- Node.js 26+
- 技能目录中每个技能是一个子目录，包含 `SKILL.md`

```powershell
cd C:\path\to\skill-router
npm ci
npm test
npm run typecheck
```

CLI、stdio MCP 和 daemon 都直接运行 TypeScript 源码，不需要构建；依赖从 `node_modules` 解析。

## 准备配置

配置文件按以下优先级查找：

1. `--config <path>`
2. 环境变量 `SKILL_ROUTER_CONFIG`
3. `<PLUGIN_DATA>/config.jsonc`（仅当 `PLUGIN_DATA` 已设置）
4. `~/.config/skill-router/config.jsonc`

设置了 `PLUGIN_DATA` 时，以 `<PLUGIN_DATA>/config.jsonc` 为准，不会再回退到 home 默认路径。找不到配置时返回 `CONFIG_ERROR`，不会猜测用户目录。

最小配置：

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

`roots[].path` 和 `allowedSymlinkTargets` 支持 `~`；相对路径按配置文件所在目录解析。完整字段和默认值见 [配置参考](configuration.md)。

## CLI

```text
skill-router mcp [--config <path>]
skill-router search "<query>" [-k N] [--root <label>] [--json]
skill-router locate <id> [--json]
skill-router list [--json] [--root <label>] [--domain <name>] [--all]
skill-router hint "<text>" [--json]
skill-router hint --stdin-hook <codex|agy>
skill-router status [--json] [--check-hosts]
```

`--config` 可以放在子命令前后任意位置。无子命令时默认进入 `mcp`。

### search

```powershell
node src/index.ts search "zotero 批量打标签" -k 5 --config C:\path\to\config.jsonc
node src/index.ts search "cuda 核函数 性能" --root central --json
node src/index.ts search "" -k 10
```

- `-k` / `--limit`：正整数；实际返回数还会受 `search.maxLimit`（默认 15）限制。
- `--root`：只搜索指定 label 的根目录。
- `description` 返回完整 frontmatter description（空白规范化），不再有 240 字摘要；完整序列化响应受预算限制（`limit <= 5` 时 ≤ 4,000 chars，`limit > 5` 时 ≤ 8,000 chars），超预算时可能截断最长 description 或丢弃末尾结果。
- 空查询（`""` 或 `"*"`）返回领域分组（`domains`），用于浏览索引概况。
- 文本输出每条两行：`score  id  description` 与缩进的 `path`；`--json` 输出同一响应的 JSON（字段为 `description`）。

### locate

```powershell
node src/index.ts locate zotero-suite --json
```

返回 `id`、`name`、`version`、完整 `description`（不截断）、`path`、`baseDir`、符号链接情况下的 `realPath` / `realBaseDir`、`sizeBytes`、`topLevelDirs`（单层 `readdir`）、`domain`、`manualOnly`、`root`。

被 `exclude` 排除的技能仍可通过 `locate` 解析；普通搜索和领域分组不会返回它们。

### list

```powershell
node src/index.ts list
node src/index.ts list --json
node src/index.ts list --root matlab-ai-and-statistics
node src/index.ts list --domain matlab --json
node src/index.ts list --all --json
```

- 默认只列 searchable 记录（受 `exclude` 影响）；`--all` 包含被排除的技能，并标记 `excluded`。
- `--root` 按 root 的 `label` 过滤；`--domain` 按 domain 过滤。
- 文本输出是 TSV：`id`、`root`、`domain`、`path`；`--all` 时被排除的记录末尾多一个 `excluded` 列。
- `--json` 输出：`{ "total", "returned", "skills": [{ "id", "root", "domain", "path", "realPath"?, "excluded" }] }`。
- `total` 是过滤前的候选数（`--all` 时为全部记录，否则为 searchable）；`returned` 是过滤后的条数。
- 这是 CLI 能力，不增加 MCP 工具；MCP 仍只有 `search_skills` 与 `locate_skill`。

### status

```powershell
node src/index.ts status
node src/index.ts status --json
node src/index.ts status --check-hosts
```

- `status`：索引条目数、扫描数、索引数、排除数、符号链接数、坏链数、诊断和冲突。
- `status --check-hosts`：逐个探测配置根目录和 `allowedSymlinkTargets`，输出包含 `ok` / `denied` / `missing` 的 JSON 数组；不会修改宿主配置。

### hint

```powershell
node src/index.ts hint "帮我给文献批量打标签"
node src/index.ts hint "今天天气怎么样"
node src/index.ts hint "帮我给文献批量打标签" --json
```

双门控：`score >= hint.minScore`（默认 4.0）且 `coverage >= hint.minCoverage`（默认 0.5）。最多返回 2 条（`hint.limit` 运行时上限为 2）；`summary` 是 hint 行的短摘要，最长 `hint.maxSummaryChars`（默认 80 字），不是 search 结果的完整 `description`。无命中时不输出，退出码 0。

早退发生在扫描之前：文本短于 `hint.minQueryChars`（默认 8）、以 `/` 开头的命令、纯寒暄或确认，直接返回。

`hint --json` 输出：

```json
{ "hits": [{ "id": "...", "summary": "...", "path": "...", "score": 12.3, "coverage": 0.8 }] }
```

### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（包括 hint 无命中、hook fail-open） |
| `1` | 参数错误（缺 query/id、非法 limit、非法 `--stdin-hook` 等） |
| `2` | 配置、扫描或目录错误（`CONFIG_ERROR` 等） |

日志只写 stderr；`--json` 时 stdout 只有 JSON。hook 调用是 fail-open：配置/扫描错误时退出 0 且不输出，避免阻断宿主提问。

## MCP

启动 stdio server：

```powershell
node src/index.ts mcp --config C:\Users\<you>\.config\skill-router\config.jsonc
```

通用客户端配置：

```jsonc
{
  "mcpServers": {
    "skill-router": {
      "command": "node",
      "args": [
        "C:/path/to/skill-router/src/index.ts",
        "mcp",
        "--config",
        "C:/Users/<you>/.config/skill-router/config.jsonc"
      ]
    }
  }
}
```

连接后模型应：

1. 在任务可能需要本地专门技能时调用 `search_skills`
2. 从返回结果的 `description` 判断技能是否适用，拿到绝对 `path`
3. 用宿主自己的 read 工具打开 `SKILL.md`
4. 已知 id 时改用 `locate_skill`
5. 本对话已经发现该技能（已知 id/description/path，或已加载其 `SKILL.md` 正文）后，后续直接复用，不再为同一技能调用 `search_skills`；只有在对话中没有相关技能或不确定技能是否存在时才重新搜索

`initialize` 的 `instructions` 是短指针：优先加载 `skill-router` bootstrap skill，否则直接使用两个工具。工具带 `readOnlyHint`、`idempotentHint`、`destructiveHint: false`、`openWorldHint: false` 注解。复用规则写在 `search_skills` 的工具 description 和 bootstrap skill 正文中；复用只依赖当前对话上下文，上下文压缩或新会话后回退到 `search_skills` / `locate_skill`。

服务端同时支持 legacy `<= 2025-11-25` 和现代 `2026-07-28`，每条连接固定一种协议代际。OpenCode 的 `protocol` 可设为 `auto`（默认探测现代协议后回退）、`legacy` 或 `2026-07-28`。细节见 [MCP 协议与工具契约](protocol.md)。

## 在宿主里手动选择技能

中央技能库不会被注册为宿主原生 skills root，所以 200+ 底层技能不会出现在原生技能选择器里；常驻的只有 `skill-router` bootstrap skill。

- **OpenCode**：`@skill-router` 加载 bootstrap skill，或直接调用 `search_skills` / `locate_skill` direct 工具
- **Agy**：`/skill-router`，或调用 `skill-router_router` 命名空间下的 MCP 工具
- **Codex**：让模型调用 `search_skills` / `locate_skill`；可选 `UserPromptSubmit` hook 在每轮提示相关技能
- **任意宿主**：用 CLI `search` / `locate` 拿到路径，再让模型读取

宿主接入方式见 [宿主集成](hosts.md)；需要随插件分发 bootstrap skill 或 hook 时，用 thin 插件模板（不打包，`scripts/install-hosts.ps1`）。

## 宿主 hook 可选

一律使用 stdin JSON，禁止在命令行拼接 `"$PROMPT"`。

### Codex `UserPromptSubmit`

```powershell
node src/index.ts hint --stdin-hook codex --config C:\path\to\config.jsonc
```

有命中时输出：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "[skill-router] ..."
  }
}
```

没有命中时不输出。Codex 会把以 `[` 开头的裸文本当作无效 JSON，因此这里必须输出对象。

### Agy `PreInvocation`

```powershell
node src/index.ts hint --stdin-hook agy --config C:\path\to\config.jsonc
```

读取 `lastUserInput` 和 `invocationNum`，只在首轮（`invocationNum === 0`）注入：

```json
{ "injectSteps": [{ "systemMessage": { "systemMessage": "[skill-router] ..." } }] }
```

没有命中、非首轮或输入超长时输出 `{"injectSteps":[]}`。

hook 不是必需的：MCP 的 `instructions` 和工具描述才是基础触发器。上线前应测量它对 Prompt Cache 的影响。

## 权限

宿主需要能读取：

- 每个 `roots[].path`
- 每个 `allowedSymlinkTargets` 目标

例如：

- `C:\Users\<you>\.skills-manager\skills`
- `C:\Users\<you>\.matlab\agentic-toolkits\matlab\skills-catalog`

路由器只读取技能目录项和 `SKILL.md` 的 frontmatter/前缀，不读取 `references/`、`scripts/`、`assets/` 正文。它不会注册原生技能根，也不会修改宿主配置。

用 `status --check-hosts` 在接入前检查权限缺口。

## 排错

### `CONFIG_ERROR: Config file not found`

按 `--config` → `SKILL_ROUTER_CONFIG` → `PLUGIN_DATA` → `~/.config/skill-router/config.jsonc` 的顺序检查。错误信息会列出实际搜索过的路径。

### 搜索为空

1. `status --json` 看 `indexed`、`excluded`、`diagnostics`
2. 确认 `roots[].path` 存在且包含 `<skill>/SKILL.md`
3. 检查 `exclude` 是否排除了目标技能（`locate` 仍可解析）
4. 检查 `search.minScore` 是否过高
5. `status --check-hosts` 检查宿主权限

### 符号链接技能不可见

确认 `followSymlinks` 为 true，且链接目标位于 `allowedSymlinkTargets` 内。越界链接会被安全校验拒绝。

### Codex hook 不执行

Codex 要求首次在 `/hooks`（或 Settings → Hooks）手工信任 hook；未信任的 hook 只会被列出。

### Agy hook 不注入

Agy 只接受 `invocationNum === 0` 的首轮；检查 stdin JSON 是否包含 `lastUserInput` 和 `invocationNum`。

### OpenCode 提示协议不兼容

把 MCP 配置里的 `protocol` 改成 `auto` 或 `legacy`。现代协议固定为 `2026-07-28` 时，服务端不支持会直接连接失败。

## 自检清单

```powershell
npm test
npm run typecheck
node src/index.ts status --json
node src/index.ts status --check-hosts
node src/index.ts search "zotero 批量打标签" -k 5 --json
node src/index.ts locate zotero-suite --json
node src/index.ts hint "帮我给文献批量打标签"
node src/index.ts hint "今天天气怎么样"
```
