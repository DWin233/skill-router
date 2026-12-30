# MCP 协议与工具契约

服务端基于官方 MCP TypeScript SDK v2（`@modelcontextprotocol/server@2.4.0`）实现，使用 `McpServer` + `serveStdio` + `StdioServerTransport`。工具实现、path-only 契约和 catalog 逻辑都不依赖协议代际。

## 工具

### `search_skills`

输入：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 是 | 自然语言查询；空字符串返回领域分组 |
| `limit` | integer | 否 | 1..15；默认使用配置 `search.defaultLimit` |
| `root` | string | 否 | 只搜索指定 label 的根目录 |

输出是一段 JSON 文本：

```json
{
  "totalIndexed": 201,
  "returned": 1,
  "results": [
    {
      "id": "zotero-suite",
      "name": "zotero-suite",
      "description": "...",
      "path": "C:/.../zotero-suite/SKILL.md",
      "domain": "general",
      "sizeBytes": 5321,
      "score": 12.34
    }
  ]
}
```

空查询额外返回 `domains`：

```json
{
  "totalIndexed": 201,
  "returned": 0,
  "results": [],
  "domains": [{ "name": "matlab", "count": 42, "sampleIds": ["..."] }]
}
```

`description` 是完整的 frontmatter description，只做空白规范化，不按字段长度截断；自然边界是 frontmatter ≤ 8 KiB 和索引期每字段 150 token 上限。完整的序列化搜索响应受预算限制：`limit <= 5` 时 ≤ 4,000 chars，`limit > 5` 时 ≤ 8,000 chars；超预算时先从最长 `description` 每次裁掉 32 chars，仍超预算再丢弃末尾结果。`score` 只用于排序/过滤，不是稳定 API。`hint` 行的短摘要字段仍叫 `summary`。

### `locate_skill`

输入：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 技能 id |

输出是一段 JSON 文本，包含：

- `id`、`name`、`version`
- 完整 `description`（不截断，仅空白规范化）
- `path`、`baseDir`
- 符号链接情况下的 `realPath`、`realBaseDir`
- `sizeBytes`
- `topLevelDirs`（只做一层 `readdir`，不递归）
- `domain`、`manualOnly`、`root`

被 `exclude` 排除的技能仍可 `locate`。

### Path-only 保证

两个工具都不会：

- 返回 `body`、文件正文或文件内容
- 返回递归文件列表
- 读取调用方传入的任意路径
- 读取 `references/`、`scripts/`、`assets/` 内容

模型拿到 `path` 后，必须用宿主自己的 read 工具打开 `SKILL.md`。

返回完整 `description` 不改变 path-only 保证：`description` 是 frontmatter 元数据，不是 `SKILL.md` 正文；`locate_skill` 也不返回文件内容。

### Instructions、链式解析与复用

`initialize` / `server/discover` 的 `instructions` 是短指针 + 兜底：优先加载 `skill-router` bootstrap skill，否则直接使用 `search_skills` / `locate_skill`。长度 ≤ 200 字符。

`search_skills` 的 description 还承担链式触发和会话内复用约定：

- 复用：当前对话已知技能的 id/description/path，或已加载其 `SKILL.md` 正文时直接复用，不再为同一技能调用 `search_skills`；已知 id 用 `locate_skill`。这条规则只占一句，保持 `tools/list` 完整序列化 ≤ 1,200 chars（ADR 0002）。完整复用和 chaining 规则在 bootstrap skill 正文中。
- 链式触发：读取到的 `SKILL.md` 点名其他技能时，去掉 `namespace:` 前缀、前导 `/` 或 `@`，再用 `locate_skill` 或 `search_skills` 解析（与工具 description 的 `use locate_skill or search_skills` 一致）。

工具注解：

```json
{
  "readOnlyHint": true,
  "destructiveHint": false,
  "idempotentHint": true,
  "openWorldHint": false
}
```

## 双协议

服务端在同一个 stdio 进程里支持两代协议，但**每条连接固定一种代际**。客户端通过首包决定代际，不能在同一连接中途切换。

### 现代 `2026-07-28`

- 无 `initialize` / `notifications/initialized` 握手
- 每个请求在 `params._meta` 中携带：
  - `io.modelcontextprotocol/protocolVersion`
  - `io.modelcontextprotocol/clientCapabilities`
  - 可选 `io.modelcontextprotocol/clientInfo`
- 客户端首包通常是 `server/discover`
- `server/discover` 返回 `supportedVersions`、`capabilities`、`instructions`、`ttlMs`、`cacheScope`，`serverInfo` 在结果 `_meta`
- `tools/list` 也带 `ttlMs`、`cacheScope`
- 所有现代结果带 `resultType: "complete"`
- `supportedVersions` 只列现代版本 `["2026-07-28"]`
- 请求版本不支持 → `-32022 UnsupportedProtocolVersion`，`data.supported` / `data.requested`
- 缺 `clientCapabilities` → `-32602`
- 现代协议已移除 `ping`，现代请求中的 `ping` → `-32601`
- `ttlMs` 默认 0，`cacheScope` 默认 `private`

### Legacy `<= 2025-11-25`

- 使用 `initialize` 握手协商版本
- 支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`、`2024-10-07`
- 未知版本回落到 `2025-11-25`
- 兼容只带 `protocolVersion`、缺少 `capabilities` / `clientInfo` 的旧式握手（适配层补默认值）
- 缺少 `protocolVersion` 的握手由 SDK schema 校验返回 `-32603`
- SDK 不强制“先 initialize 才能调用工具”的门禁

## 错误与边界

| 场景 | 行为 |
| --- | --- |
| 工具参数不符合共享 schema / parser | `isError` 工具结果（不是 JSON-RPC 错误） |
| `CatalogError`（如 `SKILL_NOT_FOUND`） | `isError` 工具结果，文本为 `{code,message}` JSON |
| 其他工具执行异常 | `isError` 工具结果，`code` 为 `INTERNAL_ERROR` |
| 工具结果无法序列化 | `isError` 工具结果，`INTERNAL_ERROR` |
| 未知工具 | JSON-RPC `-32602` |
| 未知方法（`prompts/list`、`resources/list`、现代 `ping`） | `-32601` |
| 现代请求版本不支持 | `-32022` + `supported` / `requested` |
| 现代请求缺必需 `_meta` 字段 | `-32602` |
| 非法 JSON / JSON-RPC 帧 | SDK transport 静默丢弃，不回复 |
| 单行超过 1 MB | transport 关闭连接并让进程退出 |
| stdin EOF | 中止未完成请求 |

没有 `-32002` 初始化门禁；`-32700` / `-32600` 也不再由本服务端发出。这些行为来自官方 SDK 的 stdio transport，接入方不应依赖旧的错误矩阵。

## 实现细节

- `McpServer` 注册两个工具；`tools/list` 直接暴露 `src/toolset.ts` 的 JSON Schema（`additionalProperties: false`），参数校验由共享 parser 负责。
- `Semaphore(32)` 限制同时执行的 catalog 调用；SDK 会并发分发请求，上限由适配层保证。
- `StdioServerTransport` 的 `maxBufferSize` 设为 1 MB。
- legacy `initialize` 的 `capabilities` / `clientInfo` 由适配层在 SDK 校验前补默认值；显式传入的非法值不会被覆盖。
- `runMcp(catalog, streams?)` 保留自定义 Readable/Writable 入口，便于进程内测试。
- 依赖和 zod 从 `node_modules` 解析；可选的单文件 exe（`npm run build:exe`）会把它们打包进去。

## 互操作验证

| 客户端 | 模式 | 结果 |
| --- | --- | --- |
| OpenCode 2.4.4 | `2026-07-28` | `connected` |
| OpenCode 2.4.4 | `auto` | `connected` |
| OpenCode 2.4.4 | `legacy` | `connected` |
| Codex CLI 0.169.0 | legacy | 实际调用 `search_skills` 并返回路径 |
| Agy 1.5.24 | legacy | 实际调用 `search_skills` 并返回路径 |
| 构建产物 e2e | legacy + modern | `server.mjs` 全流程通过 |

`tests/mcp.test.ts` 覆盖双协议、`_meta` 校验、`-32022`、工具 schema、错误语义、100 请求突发、背压、EPIPE、>1 MB 关闭、stdout 每行一个完整 JSON 等；测试数量以 `npm test` 输出为准。

协议规范参考：

- <https://modelcontextprotocol.io/specification/2026-07-28>
- <https://modelcontextprotocol.io/specification/2025-11-25>
- <https://github.com/modelcontextprotocol/typescript-sdk>
