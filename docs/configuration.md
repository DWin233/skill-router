# 配置参考

配置文件使用 JSONC：支持 `//`、`/* ... */` 注释和尾逗号，允许 UTF-8 BOM。未知字段会被忽略；已知字段类型错误会返回 `CONFIG_ERROR`。

## 发现顺序

| 优先级 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `--config <path>` | 相对路径按当前工作目录解析 |
| 2 | `SKILL_ROUTER_CONFIG` | 相对路径按当前工作目录解析 |
| 3 | `<PLUGIN_DATA>/config.jsonc` | 仅在 `PLUGIN_DATA` 已设置时使用；缺失时不再回退 |
| 4 | `~/.config/skill-router/config.jsonc` | 默认路径 |

`PLUGIN_DATA` 由宿主环境设置。首次运行且 `<PLUGIN_DATA>/config.jsonc` 不存在时，server 会从公共模板 `shared/config.template.jsonc` 复制一份；之后以 `<PLUGIN_DATA>/config.jsonc` 为准。存在显式 `--config` 或 `SKILL_ROUTER_CONFIG` 时不做种子复制。

仓库只提交公共模板 `shared/config.template.jsonc`。默认个人配置是 `~/.config/skill-router/config.jsonc`；运行或自检时也可以用 `--config <path>` 显式指定别的文件。

thin 宿主插件（`hosts/*` 模板渲染后）通过 `mcp.json` / `mcp_config.json` 里的 `SKILL_ROUTER_CONFIG` 指向个人配置（默认 `~/.config/skill-router/config.jsonc`）；仓库不提供 `hosts/*/config.jsonc`。

找不到配置时返回 `CONFIG_ERROR`，CLI 退出码为 `2`，MCP 进程写 stderr 后退出。

## 完整示例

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
    },
    {
      "path": "D:/team-skills",
      "label": "team",
      "followSymlinks": false
    }
  ],
  "exclude": ["grill-with-docs", "handoff", "implement-spec"],
  "search": {
    "defaultLimit": 5,
    "maxLimit": 15,
    "minScore": 1.5
  },
  "index": {
    "bodyPrefixChars": 2048,
    "maxPrefixLines": 40,
    "maxHeadings": 6,
    "maxTriggerClauses": 12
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

## roots

`roots` 是唯一必填的顶层字段，必须是非空数组。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 必填 | 技能根目录；必须是非空字符串 |
| `label` | string | 目录 basename | 搜索时 `--root` / `root` 参数使用；所有 label 必须唯一 |
| `followSymlinks` | boolean | `true` | 是否跟随根目录内的符号链接/junction |
| `allowedSymlinkTargets` | string[] | `[]` | 允许链接指向的目录白名单 |

路径行为：

- `~` 展开为用户 home
- 相对路径按**配置文件所在目录**解析（不是当前工作目录）
- `allowedSymlinkTargets` 同样支持 `~` 和相对路径
- 越界的符号链接会被安全校验拒绝；目标必须在根目录内或白名单内

扫描只识别 `<root>/<skill>/SKILL.md` 结构。根目录可以包含多级子目录，受 `limits.maxDepth` 限制。

## exclude

技能 id 数组，默认 `[]`，大小写不敏感。

被排除的技能：

- 不出现在普通 `search` 结果和领域分组中
- 仍可被 `locate_skill` / `locate` 解析
- 不会被 `hint` 推荐（`disable-model-invocation` 也会过滤）

## 技能 frontmatter

路由器读取每个 `SKILL.md` 的 YAML frontmatter。与本项目行为相关的字段：

- `name` / `description` / `version`：用于索引、搜索结果和 `locate` 返回的完整 `description`，以及 `hint` 行的短 `summary`
- `disable-model-invocation: true`：标记为 `manualOnly`；`hint` 永远不会推荐，`search` 结果会带 `manualOnly: true`，仍可通过 `locate` 或显式 id 使用

## search

| 字段 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `defaultLimit` | `5` | 1..`maxLimit` | 未传 limit 时的返回数 |
| `maxLimit` | `15` | 1..15 | 最大返回数 |
| `minScore` | `1.5` | 0..1e9 | 低于该分数的结果不返回 |

搜索结果返回完整 `description`，没有按字段长度截断的配置；响应总量由预算控制（`limit <= 5` 时 ≤ 4,000 chars，`limit > 5` 时 ≤ 8,000 chars，超预算时截断最长 description 或丢弃末尾结果）。已移除的 `search.maxSummaryChars` 属于未知字段，会被忽略。

## index

这些字段控制 frontmatter 和 `SKILL.md` 前缀的索引量，影响搜索信号，不影响 path-only 契约。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `bodyPrefixChars` | `2048` | 索引 `SKILL.md` 正文前缀的最大字符数 |
| `maxPrefixLines` | `40` | 正文前缀最大行数 |
| `maxHeadings` | `6` | 参与评分的标题数上限 |
| `maxTriggerClauses` | `12` | 触发子句上限 |

`description` 不再有按字段长度截断的配置：索引期每个字段最多参与 150 个 token，frontmatter 受 `limits.maxFrontmatterBytes` 限制；`locate` 返回完整 description。已移除的 `index.maxDescriptionChars` 和 `index.locateDescriptionChars` 属于未知字段，会被忽略。

## rules

`rules` 是 `技能 id -> 额外关键词/别名` 的映射：

```jsonc
{
  "rules": {
    "zotero-suite": ["zotero", "文献", "论文", "mineru", "笔记", "标签"],
    "ncu-rep-analyzer": ["ncu", "cuda", "核函数", "性能分析"]
  }
}
```

用于给特定技能补充领域词，不改变技能 id。

## aliases

同义词组数组，每组内的词在查询和索引时互相扩展：

```jsonc
{
  "aliases": [["文献", "论文", "paper", "zotero", "citation"]]
}
```

空组会被忽略；非字符串条目会返回 `CONFIG_ERROR`。

## limits

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `maxDepth` | `4` | 根目录下扫描的最大目录深度 |
| `maxSkills` | `2000` | 单次索引的技能数上限 |
| `maxSkillBytes` | `131072` | 单个 `SKILL.md` 大小上限（128 KiB） |
| `maxFrontmatterBytes` | `8192` | frontmatter 大小上限（8 KiB） |
| `refreshTtlMs` | `30000` | 进程内索引刷新 TTL（毫秒） |

超过大小/深度限制会产生 diagnostic，而不是让整个索引失败。

## hint

| 字段 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `true` | boolean | 是否启用 hint |
| `limit` | `2` | 1..15（运行时上限 2） | 最多返回条数 |
| `minScore` | `4.0` | 0..1e9 | 分数门控 |
| `minCoverage` | `0.5` | 0..1 | 查询覆盖率门控 |
| `minQueryChars` | `8` | 0..100000 | 早退长度阈值 |
| `minQueryTerms` | `2` | 0..1000 | 最少有效词数 |
| `maxSummaryChars` | `80` | 1..100000 | hint 行短摘要 `summary` 的上限（由 description 概括） |
| `earlyExit` | `true` | boolean | 是否启用短文本/命令/寒暄早退 |

`hint` 使用双门控：分数和覆盖率同时达标才输出。

## 数值与类型校验

- 数值必须是有限 number；越界值会被限制到合法范围
- 整数字段会截断小数
- 布尔字段必须是 boolean
- 字符串数组的每一项必须是字符串；空白项会被丢弃
- `roots` 为空、label 重复、根目录 `path` 为空都会返回 `CONFIG_ERROR`
- 未知字段被忽略，便于向前兼容

## 常见配置示例

### 只有中央库

```jsonc
{
  "roots": [
    {
      "path": "~/.skills-manager/skills",
      "label": "central",
      "followSymlinks": false
    }
  ]
}
```

### 多个根目录

```jsonc
{
  "roots": [
    { "path": "~/.skills-manager/skills", "label": "central" },
    { "path": "D:/team-skills", "label": "team", "followSymlinks": false }
  ]
}
```

### 允许 MATLAB 目录的 junction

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

接入前运行 `node src/index.ts status --check-hosts` 验证权限。
