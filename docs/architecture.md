# 架构

## 目标

Skill Router 是本地技能的**路径发现层**，不是内容代理：

- 只回答“哪个技能可能适用、它的 `SKILL.md` 在哪”。
- 只读取目录项、frontmatter 和 `SKILL.md` 前缀，不读取完整正文或资源。
- 内容由宿主原生 read 工具读取；路由不执行技能，也不嵌套执行技能。
- 200+ 底层技能不进入宿主原生技能列表，避免首轮 token 随技能数增长。

当前提供两个只读 MCP 工具：`search_skills`、`locate_skill`。CLI、stdio MCP 和 HTTP daemon 复用同一份 catalog 与工具契约。

## 非目标

- 不返回 `body`、文件正文、资源内容或递归文件列表。
- 不接受调用方传入的任意路径；只返回索引内技能的路径。
- 不把中央技能库注册为宿主原生 skills root。
- 不修改任何宿主配置；安装、权限和 hook 信任都由用户完成。
- 不在服务端执行 skill，也不实现 MCP Prompts / Resources。
- 不做文件监听、数据库、向量检索、写工具或写 CLI。

## 模块边界

```text
src/core/       config、frontmatter、scanner、security、text/rank、concepts、catalog、hint
src/toolset.ts  共享工具契约：工具名、描述、JSON Schema、输入校验、执行、hint 行格式
src/adapters/   MCP stdio server（官方 SDK v2）、CLI
src/index.ts    入口：无参数 / mcp -> MCP，否则 CLI
src/hosts/      OpenCode V2 进程内插件源码
hosts/          Codex / Agy / OpenCode thin 模板（占位符，由 install-hosts.ps1 渲染）
shared/         config.template.jsonc 与 bootstrap skill 源文件
scripts/        install-daemon.ps1、install-hosts.ps1
tests/          node --test 测试与 fixture
```

`hosts/*` 不保存打包后的 server 或 plugin：manifest、skills、hooks 和 `plugin.js` 只是占位模板，由 `scripts/install-hosts.ps1` 渲染到本机目录。MCP 指向 `node <repo>/src/index.ts mcp`。

依赖方向：

```text
src/core/*  <-  src/toolset.ts  <-  src/adapters/* / src/hosts/*
```

`toolset.ts` 是工具名、描述、schema、输入校验和执行语义的唯一来源。MCP 用一个 StandardSchema 适配器把共享 JSON Schema 原样暴露给 `tools/list`，参数校验仍由共享 parser 负责；OpenCode 直接消费同一份 JSON Schema。

## Path-only 与宿主读取

- `search_skills` / `locate_skill` 返回逻辑 `path` / `baseDir`；符号链接技能的 `realPath` / `realBaseDir` 与逻辑路径不同时额外返回。
- 宿主优先读 `path`；若宿主权限系统按 canonical path 检查而拒绝，再读 `realPath`。
- 宿主需要同时放行 `roots[].path` 和每个 `allowedSymlinkTargets`，否则 junction 技能会读取失败。
- 扫描期白名单只防“意外越界”。路径交出后，最终读取由宿主权限模型决定；path-only 不承诺抵御同一用户的恶意重定向竞态。需要该威胁模型时使用 OS 沙盒。

## 触发架构

底层技能不能全部常驻，因此采用渐进披露：

| 层 | 机制 | 上下文成本 |
| --- | --- | --- |
| 1 | `skill-router` bootstrap skill，只常驻 name + description | 首轮只计 name + description；正文按需加载 |
| 2 | 两个工具的 description + MCP `initialize.instructions` | 工具描述始终可见；instructions 由宿主决定是否注入 |
| 3 | 宿主首轮 `hint` hook，命中时注入 1–2 行 | 命中时少量；可关闭 |
| 4 | 宿主 always-on 规则 | 可选；本项目不依赖它 |

约定：

- bootstrap skill 的正文只在模型加载后进入上下文，内容包括 side files、空查询 overview 和 chaining 细节。
- `search_skills` description 承担链式触发和 id 归一化：读取到的 `SKILL.md` 点名其他技能时，去掉 `namespace:`、前导 `/` 或 `@`，再用 `locate_skill` / `search_skills` 解析。
- MCP `instructions` 只做指针 + 兜底：优先加载 `skill-router` skill，否则直接使用两个工具。
- 本项目不附带 always-on `rules/AGENTS.md`；触发由 skill description、eager tool descriptions、MCP instructions 和首轮 hint 负责。
- “技能调用技能”是 Agent 逐级定位和读取，不是 router 在服务端自动执行。子代理需要 MCP 权限，或由父 Agent 传入下游路径。

## 安全不变量

- **路径字符**：扫描相对路径拒绝 `:`（NTFS ADS）、保留设备名（`CON`/`NUL`/`AUX`/`COM1`…）、UNC、盘符、绝对路径、`.`/`..` 段、反斜杠和空段。
- **软链白名单**：`followSymlinks=false` 跳过链接；`true` 时 `realpath(link)` 必须位于 `realpath(root)` 或任一 `allowedSymlinkTargets` 内，否则跳过并记 `symlink-outside`。目标不存在记 `broken-symlink`，不让整个 refresh 失败。
- **`SKILL.md` 自身**：用 `lstat` 读取；若它是软链，必须单独做 realpath 白名单校验，不能只信技能目录。
- **缓存不授权**：缓存键由 root 身份和逻辑路径组成，戳包含 `dev:ino:size:mtimeMs:ctimeMs`；返回 Top-K / `locate` 前重新 realpath / 白名单 / stat 校验。
- **无资源读取**：不读取 `references/`、`scripts/`、`assets/`；`topLevelDirs` 只做单层 `readdir` + `lstat`，不递归。
- **上限**：query ≤ 4,000 字；id ≤ 200 字；hint 文本 ≤ 8,000 字；MCP 单行输入 ≤ 1 MB；`SKILL.md` ≤ 128 KB；frontmatter ≤ 8 KB。
- **只读**：没有写工具或写 CLI，进程不修改配置、技能库或宿主配置。

## 相关文档

- [配置参考](configuration.md)：发现顺序、字段、默认值、种子与模板。
- [检索](search.md)：索引范围、字段权重、评分、查询语义、评估。
- [MCP 协议与工具契约](protocol.md)：工具输入输出、双协议、错误与边界。
- [宿主集成](hosts.md)：Codex / Agy / OpenCode / Magpie、权限、链式调用。
- [开发与发布](development.md)：构建、测试、依赖、发布检查。
- [架构决策记录](adr/README.md)：已锁定的设计选择与理由。
