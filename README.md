# Skill Router

面向编码代理的 path-only 本地技能路由器。它索引本地 `SKILL.md` 文件，只返回绝对路径和元数据，不返回文件正文；正文由宿主用自己的文件工具读取。

- 2 个只读 MCP 工具：`search_skills`、`locate_skill`
- CLI：`mcp`、`search`、`locate`、`hint`、`status`
- 单文件分发：官方 MCP TypeScript SDK v2 在构建期被打包进 `dist/server.mjs`，运行时不需要 `node_modules`
- MCP stdio 双协议：现代 `2026-07-28`（`server/discover` + 每请求 `_meta`）与 legacy `<= 2025-11-25`（`initialize` 握手）
- 不修改宿主配置，不把中央技能库注册为宿主原生 skills root；索引只读取 `SKILL.md` 的 frontmatter 和正文前缀，返回体不含正文，也不读取 `references/`、`scripts/`、`assets/`

## 快速开始

要求 Node.js 26+。只有从源码构建时才需要 Bun。

```powershell
cd C:\path\to\skill-router
npm install
npm run build          # dist/server.mjs（需要 Bun）
npm run typecheck
npm test
```

如果本地已有构建产物，可以直接使用 `dist/server.mjs`，跳过构建。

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
node dist/server.mjs status --json
node dist/server.mjs status --check-hosts
node dist/server.mjs search "zotero 批量打标签" -k 5
node dist/server.mjs locate zotero-suite
```

`status` 报告索引数量与诊断；`status --check-hosts` 逐个检查配置根目录和符号链接目标是否能被当前用户读取。

### 3. 启动 MCP

```powershell
node dist/server.mjs mcp --config C:\Users\<you>\.config\skill-router\config.jsonc
# 不写子命令时默认也是 mcp
node dist/server.mjs --config C:\Users\<you>\.config\skill-router\config.jsonc
```

通用 MCP 客户端配置（字段名按宿主调整）：

```jsonc
{
  "mcpServers": {
    "skill-router": {
      "command": "node",
      "args": [
        "C:/path/to/skill-router/dist/server.mjs",
        "mcp",
        "--config",
        "C:/Users/<you>/.config/skill-router/config.jsonc"
      ]
    }
  }
}
```

模型调用 `search_skills` 拿到绝对路径后，再用宿主自己的 read 工具打开 `SKILL.md`。`locate_skill` 用于已知技能 id 的场景。

### 4. 接入宿主

```powershell
npm run build:hosts    # 刷新 hosts/{codex,agy,opencode} 并组装 dist/hosts/*
```

- Codex：安装本地 marketplace 和插件，首次手工信任 hook
- Agy：`agy plugin validate --strict` 后 `agy plugin install`；`hosts/agy` 可直接从 GitHub tag 安装
- OpenCode：把 `hosts/opencode` 目录加入 `plugins`；插件包名和 id 都是 `skill-router`

完整安装命令、权限、验证方式和重装注意事项见 [宿主集成](docs/hosts.md)。

## 在宿主里怎么用

### CLI

```powershell
node dist/server.mjs search "<query>" [-k N] [--root <label>] [--json]
node dist/server.mjs locate <id> [--json]
node dist/server.mjs hint "<text>" [--json]
node dist/server.mjs hint --stdin-hook <codex|agy>
node dist/server.mjs status [--json] [--check-hosts]
```

退出码：`0` 成功，`1` 参数错误，`2` 配置/扫描/目录错误。日志写 stderr；`--json` 时 stdout 保持机器可读。详细参数、输出格式和 hook 协议见 [使用说明](docs/usage.md)。

### MCP 工具

- `search_skills`：按自然语言查询返回 `id`、`name`、`summary`、`path`、`domain`、`sizeBytes`、`score`
- `locate_skill`：按 id 返回完整 `description`、`path`、`baseDir`、`realPath`、`topLevelDirs` 等元数据

两个工具都不返回 `body` 或文件正文，也不接受调用方传入的任意路径。完整契约、双协议行为和错误语义见 [MCP 协议与工具契约](docs/protocol.md)。

### 手动选择技能

底层技能不会进入宿主原生技能选择器；只有常驻的 `skill-router` bootstrap skill 会。手动使用底层技能的方式：

- OpenCode：加载 `@skill-router` 后让模型调用工具，或直接调用 direct 工具
- Agy：`/skill-router`，或直接调用 MCP 工具
- Codex：让模型调用 `search_skills` / `locate_skill`，可选 `UserPromptSubmit` hook 做提示

### 可选 hint hook

`hint --stdin-hook codex|agy` 用 stdin JSON 接收宿主 prompt，输出宿主需要的 JSON。hook 是可选增强；MCP 的 `instructions` 和工具描述才是基础触发器。接入方法见 [使用说明](docs/usage.md#宿主-hook-可选)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [架构](docs/architecture.md) | 模块边界、path-only、触发层、安全不变量、非目标 |
| [检索](docs/search.md) | 索引范围、字段权重、评分、查询语义、评估 |
| [配置参考](docs/configuration.md) | 配置发现顺序、全部字段、默认值、示例 |
| [使用说明](docs/usage.md) | 安装、配置准备、CLI/MCP 使用、hook、权限、排错 |
| [宿主集成](docs/hosts.md) | Codex / Agy / OpenCode / Magpie 安装与验证 |
| [MCP 协议与工具契约](docs/protocol.md) | 工具 schema、双协议、结果与错误语义 |
| [开发与发布](docs/development.md) | 构建、测试、依赖、验收清单 |
| [ADR](docs/adr/README.md) | 已锁定的设计决策与理由 |

设计约束见 [架构](docs/architecture.md)；决策背景见 [ADR](docs/adr/README.md)。

## 设计约束

- **path-only**：只返回路径和元数据，不读取 `references/`、`scripts/`、`assets/` 内容
- **不写宿主配置**：安装插件、授予权限都由用户手动完成
- **不注册原生技能根**：中央库不会作为宿主的 `skills` 目录被全量暴露
- **单文件产物**：SDK 和 zod 在构建期打包，运行时不依赖 `node_modules`

## 开发

```powershell
npm ci
npm test
npm run typecheck
npm run build
npm run build:hosts
npm run build:exe      # 可选，约 110 MB
```

开发细节、依赖与发布检查见 [开发与发布](docs/development.md)。

## 许可证

MIT。`opencode-lazy-se` 的灵感来源、官方 MCP SDK 与 zod 的许可证文本见 [NOTICE](NOTICE)。
