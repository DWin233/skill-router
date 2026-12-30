# 检索

本文描述当前索引与排序行为。数值以 `src/core/rank.ts`、`src/core/catalog.ts` 和测试为准；这里不记录历史调参数字。

## 索引范围

扫描只识别 `<root>/<skill>/SKILL.md`：

- `limits.maxDepth` 限制根目录下的扫描深度；`limits.maxSkills` 限制单次索引数量。
- `SKILL.md` 超过 `limits.maxSkillBytes`（默认 128 KB）或 frontmatter 超过 `limits.maxFrontmatterBytes`（默认 8 KB）会被跳过并产生 diagnostic。
- 只读取 frontmatter + 正文前缀：`index.bodyPrefixChars`（默认 2048）和 `index.maxPrefixLines`（默认 40）。
- 从正文前缀提取 H1/H2 标题（`index.maxHeadings`，默认 6）和触发子句（`index.maxTriggerClauses`，默认 12）。
- description 完整进入索引（只做空白规范化），不按字段长度截断；`locate` 也返回完整 description。自然边界是 frontmatter ≤ 8 KiB 和索引期每字段 150 token 上限。
- 不索引完整正文，不读取 `references/`、`scripts/`、`assets/`。

## 字段与权重

索引文档由以下字段组成：

| 字段 | 来源 | 基础权重 |
| --- | --- | --- |
| `id` | 规范化后的技能 id | 7 |
| `name` | frontmatter `name` | 6 |
| `keywords` | 配置 `rules` 的人工关键词 | 5 |
| `triggers` | description 的 “Use when …” + 正文 H1/H2 | 5 |
| `aliases` | 配置 `aliases` + 内置概念组 | 4 |
| `tags` | domain / 软链分类路径 / 实体前缀聚类 | 3 |
| `description` | frontmatter description | 1.8 |
| `derivedKeywords` | 正文前缀中的标题/代码标识 | 3 |
| `derivedAliases` | 正文前缀中的 “Use when …” 子句 | 2.2 |

规则：

- 只有显式 `keywords` 会关闭 description 提权；没有 `keywords` 时 description 权重 ×2.5。
- 每个字段最多参与 150 个 token。
- `tags`、`derivedKeywords`、`derivedAliases` 是自动信号，不应反过来把每个技能都变成“显式元数据”。

## 查询语义

- 中文/英文混合 tokenize；width、大小写和拉丁重音会 fold；英文停用词丢弃。
- 配置 `rules` 提供技能级关键词；配置 `aliases` 和 `data/aliases.default.json` 提供概念组，查询与索引两侧做概念扩展。
- `@id` 是显式 id 查询；普通 id 查询有 name/id 命中加成。
- `"quoted phrase"` 提供短语加成。
- `-term` 是负向词，命中候选会被硬过滤。
- `root` 只搜索指定 label 的根目录。
- `query=""` 或 `"*"` 返回领域分组：`domains` 最多 15 组，每组带 `count` 和最多 3 个 `sampleIds`。
- query 上限 4,000 字；空白查询被拒绝（空字符串除外）。

## 评分

排序是 BM25F 风格的字段加权：

- 每个字段按 `tf / (tf + 1.2 * (0.25 + 0.75 * len / avgLen)) * idf` 计算，idf 限制在 0.25..4。
- 各字段贡献求和后乘以 `coverage^1.3`。
- 加成：精确 `@id` +40，普通 id 查询命中 id/name +30，短语 +4，name 命中最多 +1.35。
- `search.minScore` 默认 1.5。
- catalog 的显式 `@id` 路径直接返回该技能（精确 id 70，非精确 40），不经过排序和阈值；普通查询走上面的评分。
- `limit` 先按 `search.defaultLimit` / `search.maxLimit` 收敛，再用于排序和裁剪。
- `score` 只用于排序/过滤，不是稳定 API。

## 响应与预算

`search_skills` 返回：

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

- `description` 是完整 frontmatter description（空白规范化，不按字段长度截断）。
- 完整序列化响应预算：`limit <= 5` 时 ≤ 4,000 chars，`limit > 5` 时 ≤ 8,000 chars。超预算时 `fitBudget` 先从最长 `description` 每次裁掉 32 chars，仍超预算再丢弃末尾结果（安全兜底）。
- 返回体不含 `body`、正文、`baseDir` 或递归文件列表。
- `locate_skill` 不受 search 预算影响；它返回完整 description（不截断）、路径、`topLevelDirs` 和元数据。
- `hint` 行仍使用短 `summary`（上限 `hint.maxSummaryChars`，默认 80），与搜索结果的 `description` 不同。

## 评估

- `tests/search-eval.test.ts`：真实任务评估集，独立于 smoke 查询。
- `tests/search.test.ts`：tokenize、查询解析、字段权重、负例、预算和排序行为。
- `tests/hint.test.ts`：正向/负向 hint 样本、早退和 manualOnly 过滤。
- `tests/real-library.test.ts`：真实库不变量；库不存在时 skip。

评估看行为和不变量，不再在文档里维护固定技能数、固定测试数或历史分数。
