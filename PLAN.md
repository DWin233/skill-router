# Skill Router 实现方案

> 版本：v2.0（path-only 修订稿）
> 日期：2026-12-04
> 依据：`F:\opencode-chat\projects\2026-12-04_skill-router\{PLAN,HANDOFF}.md` + 本机只读实测 + @agy-oracle / @oracle 审查
> 代码落点：`F:\code\skill-router`（空 git 仓库，无 HEAD）
> **v2.0 核心变更**：Router 只负责“找到技能并告诉路径”，不再返回任何文件内容。删除 `read_skill_file`、`load_skill.body`、文件清单与分页；新增自动触发层（bootstrap skill + 工具描述 + `hint`）。

---

## 0. 结论先行

1. **定位**：Skill Router 是**路径发现层**，不是内容代理。它回答“哪个技能可能适用、它的 `SKILL.md` 在哪”，内容由宿主原生的 `read` / `glob` 读取。
2. **工具面**：只暴露 2 个只读 MCP 工具：
   - `search_skills(query, limit?, root?)` → `id/name/summary/path/domain/sizeBytes/score`
   - `locate_skill(id)` → `id/name/version/description/path/baseDir/sizeBytes/topLevelDirs/domain/manualOnly/root`
   - **不返回正文、不返回附件内容、不列文件清单。**
3. **索引范围**：frontmatter（name/description/version）+ 正文前 2 KB（仅用于标题/触发词）+ 分类标签；不索引全文、不常驻 body。描述索引上限 2,400 字（实测 `MinerU` 中文从第 1,422 字开始）。
4. **自动触发**（技能不在上下文时仍能被想起）：
   - 层 1：一个 **bootstrap skill**，常驻宿主技能目录；首轮只计 name+description（约 60 tokens），正文在调用时加载；
   - 层 2：`search_skills` 工具描述 + MCP `initialize.instructions`，**主触发器**；
   - 层 3：可选 `skill-router hint "<用户输入>"` CLI，由宿主 hook（Codex/Agy/OpenCode 各自协议见 §14.5）在模型回合前注入 1–2 行提示；冷启 410–500ms，必须早退/缓存，Phase 3 启用；
   - 层 4：可选的全局 `AGENTS.md` / Magpie `default` 一行规则。
5. **首批范围**：Core + MCP（path-only）+ CLI。三端插件包（Codex/Agy/OpenCode）与 Magpie 接入后置。
6. **构建**：`server.mjs`（约几十 KB，Node 26 直接跑）为主；`skill-router.exe` 仅“目标机没有 Node 26”时使用，不作为门控。
7. **实测门控**：冷索引 < 500 ms（path-only 实测 317 ms）、热刷新 < 80 ms、heap < 25 MB（实测 17.6 MB）、search < 20 ms。

---

## 1. 实测校准

### 1.1 中央技能库

| 项 | 实测 |
| --- | --- |
| 有效技能 | **238**（246 个非点目录项 = 90 实体 + 156 软链；其中 **8 个 `roadrunner-*` 软链悬空**） |
| 含 `references/` | 约 **148**（MATLAB 实库 148/238） |
| 资源体量 | 16,975 文件 / 153.6 MB；17 个 `.md` > 128 KB（最大 1.24 MB） |
| 单技能文件数 | 中位数 6，均值 69，最大 **12,915**（`ppt-master`，不含 `SKILL.md`） |
| 最大 `SKILL.md` | **56.6 KB**（`matlab-use-scenario-builder`） |
| 编码 | BOM 0；CRLF 50 |
| 异常 ID | `MinerU-Document-Extractor`（frontmatter `name: MinerU Document Extractor`） |
| 漂移 | 真实库会增删技能/产生悬空软链；验收用不变量，不写死 246/237 |

### 1.2 Frontmatter 真实形态（@agy-oracle 复核后修正）

| 项 | 实测 |
| --- | --- |
| `metadata` 顶层出现 | **178** 个技能 |
| `metadata` 嵌套 | **10** 个有 2–3 层（如 `citation-management` 的 `metadata.openclaw.envVars[].description`） |
| 行内 JSON | **2** 个（`MinerU-Document-Extractor` 等，`metadata: {"openclaw":{...}}`） |
| 块标量 | 折叠 `>` **101** + 字面量 `|` **4** |
| `metadata.version` | 168 个有；总缺失 **78**（68 个无 metadata + 10 个有 metadata 但无 version） |
| `disable-model-invocation` | **17** 个（`drawio-skill`/`ask-matt`/`implement`/`teach`/`triage`/`retro`/`wayfinder` 等）；必须解析为 `manualOnly`，hint 默认过滤 |
| 最长 description | **1,588 字**（`MinerU`），中文从第 **1,422** 字开始 |
| 结论 | 单行正则或“一层嵌套”解析必丢数据；必须支持 2–3 层、行内 JSON 尝试解析、`>`/`>-`/`|`/`|-`、块标量内不剥 `#`、CRLF；未支持结构 → diagnostic，不得拼进 description |

### 1.3 性能基线

| 方案 | 读取量 | 冷索引 | heap | 说明 |
| --- | --- | --- | --- | --- |
| 全文 + 词频 | 3.24 MB | 299 ms（扫描 252 + 分词 47） | 14.1 MB | v1.x 基线；body 常驻 |
| **path-only（frontmatter + 2 KB 前缀）** | **1.79 MB** | **317 ms（扫描 277.7 + 分词 39.2，238 有效技能）** | **17.6 MB** | v2.0 采用；这是“读 8 KB + 全前缀分词”的**保守上界**，实际只抽取标题/触发子句，成本更低 |
| 纯 stat 刷新 | 0 | 194 ms（realpath 169 + stat 30） | — | 缓存 realpath 后可降至约 40 ms |

其他：

- `bun build --compile` → exe **109.9 MB**；`bun build --target=node` → `server.mjs` 探针 **0.3 KB**，Node 26 运行正常。
- Bun 与 Node 的 `Intl.Segmenter('zh')` 输出一致：`批量/打/标签`。
- 2 工具 schema compact **1,019 chars**（手写版）；SDK/zod 生成后为 1,133 chars，见 §7；3 工具旧稿 1,247 chars。
- 2,000 技能外推（仅作安全上限参考，不是目标）：冷索引约 **2.5–3.2 s**，热刷新约 **320–480 ms**（缓存 realpath）/ **1.4–1.7 s**（每次全量重验链接），索引 heap 约 **100–140 MB**。

### 1.4 性能测量方法（避免旧数字误导）

- 分别测：冷启动、no-op refresh、单文件变化 refresh、query p50/p95、locate p50/p95。
- TTL 内的第二次 `refresh()` 只是直接返回，**不是热扫描**；测试用 `refreshTtlMs=0` 或假时钟推进。
- 报告 `heapUsed`、进程 RSS、索引增量三个口径，不用单一 heap 数字代表占用。
- 2,000 技能夹具保持约 63% 链接、不同文本/词项；简单复制同一技能会扭曲 DF/内存/召回。
- 墙钟性能只做基准脚本的 median/p95，不作为普通单测硬断言；单测只断言功能不变量。

复现命令（节选）：

```powershell
(Get-ChildItem C:\Users\WJY\.skills-manager\skills -Force).Count
Select-String -Path 'C:\Users\WJY\.skills-manager\skills\*\SKILL.md' -Pattern '^description:\s*[>|]'
# path-only benchmark: entries=246 valid=238 links=156 prefixBytes=1791003 totalMs=317 heapMB=17.6
```

---

## 2. 技术决策

### D1. MCP 协议层使用官方 SDK v2（2026-12 修订）

原计划手写 JSON-RPC 2.0 stdio、零依赖；为降低协议完备性与后续规范演进风险，改用官方 `@modelcontextprotocol/server@2.4.0`（内部依赖 zod）。Bun 打包后 `dist/server.mjs` 约 0.90 MB（原手写版约 0.10 MB），运行时仍是单文件、不需要 `node_modules`。工具实现、path-only 契约与 catalog 逻辑不变。

### D2. 工具链

- 测试：`node --test`（Node 26 原生执行 `.ts`，已实测）。
- 类型检查：`typescript@5.9.3` + `@types/node@26.6.5`。
- 插件载荷：`bun build src/index.ts --target=node --format=esm --outfile dist/server.mjs`。
- 独立分发：`bun build src/index.ts --compile --minify --outfile dist/skill-router.exe`（可选）。
- ESM + 显式 `.ts` 后缀；`tsconfig` 开 `allowImportingTsExtensions` + `noEmit`。

### D3. 扫描缓存

1. `linkStamp`：技能目录项自身 `lstat`（`dev:ino:size:mtimeMs:ctimeMs`，bigint）。
2. `fileStamp`：`SKILL.md` 的 `lstat`（不是 `stat`），含 `dev:ino:size:mtimeMs:ctimeMs`，拒绝越界软链。
3. `realpathCache`：键为**完整规范化路径**；仅当 `linkStamp` 变化才重新 `realpath` 并重做白名单校验。
4. **缓存只加速扫描，绝不充当授权凭证**；每次真正读取前再做一次 realpath 校验。

### D4. MCP 协议

- 实现：官方 SDK v2 `McpServer` + `serveStdio` + `StdioServerTransport(maxBufferSize = 1 MB)`；每条连接固定一种协议代际，同一套工具实现服务两代。
  - 现代 `2026-07-28`：无 `initialize` / `notifications/initialized`；首包通常是 `server/discover`；包括它在内的每个请求都在 `params._meta` 携带 `protocolVersion` + `clientCapabilities`；结果带 `resultType: "complete"`；`server/discover` / `tools/list` 带 `ttlMs`（SDK 默认 0）+ `cacheScope`；`serverInfo` 在结果 `_meta` 中。
  - Legacy `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`、`2024-10-07`：`initialize` 握手协商版本；未知版本回 `2025-11-25`；缺少 `protocolVersion` 的握手由 SDK schema 校验返回 `-32603`。适配层为只带 `protocolVersion` 的旧式客户端补默认 `capabilities` / `clientInfo`。
- `server/discover.supportedVersions` 只列现代版本（`2026-07-28`），legacy 版本通过 `initialize` 协商；现代请求版本不支持 → `-32022` + `data.supported` / `data.requested`；缺 `clientCapabilities` → `-32602`。
- capabilities 仅 `{ tools: { listChanged: false } }`；不声明 prompts/resources/logging。
- `prompts/list` / `resources/list` → `-32601`；现代协议已移除 `ping`，现代请求 → `-32601`。
- 工具参数由 `src/toolset.ts` 的 parser 校验；MCP 通过 StandardSchema 适配器暴露同一 JSON Schema 给 `tools/list`；校验失败返回 `isError` 的 `{code,message}` 工具结果。非法 JSON / JSON-RPC 帧由 SDK transport 丢弃；单行 >1 MB 触发 transport 错误并关闭连接；stdin EOF 会中止未完成请求。工具调用并发由适配层 `Semaphore(32)` 限制。

### D5. Path-only

- 不读取任何 `references/`、`scripts/`、`assets/` 内容。
- `search` / `locate` 只返回 realpath 后的绝对路径；路径来源只能是索引内的技能，不接受用户传入路径。
- 宿主原生 `read` / `glob` 负责内容；权限由用户手动白名单。

### D6. 自动触发

不把 238 个技能描述塞进上下文；用“bootstrap skill + 工具描述 + 可选 hint”解决“技能不在上下文时如何被想起”。详见 §14。

---

## 3. 目录与模块契约

```text
skill-router/
├─ package.json
├─ tsconfig.json
├─ .gitignore
├─ README.md
├─ docs/
│  ├─ usage.md            # 安装、CLI/MCP、hook、权限、排错
│  ├─ configuration.md    # 配置发现与全部字段
│  ├─ hosts.md            # Codex/Agy/OpenCode/Magpie 集成
│  ├─ protocol.md         # 工具契约、双协议、错误语义
│  └─ development.md      # 构建、测试、目录、发布
├─ NOTICE                  # lazy-se / MCP SDK / zod 许可证归属
├─ PLAN.md
├─ data/
│  └─ aliases.default.json # 38 组中英概念别名（构建期静态内联）
├─ shared/
│  └─ skills/skill-router/
│     └─ SKILL.md          # 唯一 bootstrap skill 源
├─ src/
│  ├─ index.ts             # 入口：无参/mcp → MCP；search/locate/hint/status → CLI
│  ├─ core/
│  │  ├─ config.ts         # JSONC、默认值、路径展开、校验
│  │  ├─ frontmatter.ts    # 2–3 层嵌套 + 行内 JSON + 块标量
│  │  ├─ text.ts           # 中英分词、查询语法、停用词
│  │  ├─ concepts.ts       # 中英概念别名 + Aho-Corasick
│  │  ├─ rank.ts           # 显式字段 BM25F + 倒排候选
│  │  ├─ security.ts       # 扫描期 realpath 白名单、路径校验
│  │  ├─ scanner.ts        # 多 root、ID 规范化、冲突、缓存
│  │  └─ catalog.ts        # refresh / search / locate / hint / status（全 async）
│  ├─ adapters/
│  │  ├─ mcp.ts            # JSON-RPC stdio 薄壳（2 工具）
│  │  └─ cli.ts            # 参数解析与输出
│  └─ hosts/
│     └─ opencode.ts       # OpenCode V2 进程内插件源码
├─ hosts/                  # 自包含宿主包（构建产物）
├─ scripts/build-hosts.ts  # 刷新 hosts/* 并组装 dist/hosts/*
└─ tests/
   ├─ config.test.ts
   ├─ frontmatter.test.ts
   ├─ scanner.test.ts
   ├─ security.test.ts
   ├─ search.test.ts
   ├─ catalog.test.ts
   ├─ hint.test.ts
   ├─ mcp.test.ts
   ├─ cli.test.ts
   ├─ e2e.test.ts
   └─ real-library.test.ts
```

核心类型（**全 async**，避免 TTL 刷新与同步读取打架）：

```ts
export interface SkillRecord {
  id: string;            // 规范化 kebab
  dirName: string;       // 原始目录名
  name: string;          // frontmatter name
  description: string;   // 原文，最长 2,400 用于索引
  version?: string;
  root: string;          // roots[].label
  baseDir: string;       // 逻辑路径（扫描 root 下的路径，宿主可直接读）
  realBaseDir: string;   // realpath；与 baseDir 不同才对外返回
  skillPath: string;     // baseDir/SKILL.md（逻辑）
  realSkillPath: string; // realpath；与 skillPath 不同才对外返回
  sizeBytes: number;
  domain: string;        // MATLAB 分类 / 实体前缀聚类 / general
  manualOnly: boolean;   // disable-model-invocation: true
  category?: string;     // 软链目标相对分类路径（原始）
  fileStamp: string;
  linkRealpath?: string;
}

export interface SearchHit {
  id: string; name: string; summary: string;   // summary ≤ 240 字，句边界截断
  path: string; realPath?: string;             // 逻辑路径 + (软链时) realpath
  domain: string;                              // MATLAB 分类 / 实体前缀聚类
  sizeBytes: number; score: number;
  manualOnly?: boolean;                        // disable-model-invocation: true
}

export interface SearchResponse {
  totalIndexed: number;
  returned: number;
  results: SearchHit[];
  domains?: Array<{ name: string; count: number; sampleIds: string[] }>; // 空查询概览
}

export interface SkillLocation {
  id: string; name: string; version?: string;
  description: string;        // 完整描述，≤ 2,400 字，句边界截断
  path: string; baseDir: string;
  realPath?: string; realBaseDir?: string;
  sizeBytes: number;
  topLevelDirs: string[];     // 单层 readdir，如 ["references","scripts"]；不递归
  domain: string;
  manualOnly?: boolean;
  root: string;
}

export interface Diagnostic {
  code: "symlink-outside" | "broken-symlink" | "read-failed" | "frontmatter-too-large" | "invalid-frontmatter" | "duplicate-id";
  path: string; target?: string; message: string;
}

export interface StatusReport {
  entries: number;      // 非点目录项
  scanned: number;      // 有效 SKILL.md
  indexed: number;      // scanned - exclude
  excluded: number;
  symlinks: number;
  broken: number;       // 悬空软链
  conflicts: string[];
  diagnostics: Diagnostic[];
  indexMs: number;
}

export interface Catalog {
  refresh(force?: boolean): Promise<{ indexed: number; diagnostics: Diagnostic[] }>;
  search(query: string, opts?: { limit?: number; root?: string }): Promise<SearchResponse>;
  locate(id: string): Promise<SkillLocation>;
  hint(text: string, opts?: { limit?: number }): Promise<SearchHit[]>;
  status(): Promise<StatusReport>;
}
```

`Catalog` 内部用 `ensureFresh()`：TTL 内复用；过期时用单一 `inflight` Promise 合并并发刷新；新索引构建完成后整体替换引用。

---

## 4. 配置契约

默认路径：`--config` > `SKILL_ROUTER_CONFIG` > `<PLUGIN_DATA>/config.jsonc`（设置了 PLUGIN_DATA 时为准）> `~/.config/skill-router/config.jsonc`。包内 `config.jsonc` 仅作为首次运行的种子模板复制到 `<PLUGIN_DATA>/config.jsonc`；OpenCode 插件仍使用包内配置或 `SKILL_ROUTER_CONFIG`。
仓库只提交公共模板 `hosts/config.template.jsonc`；个人配置 `hosts/config.jsonc` 不入库，需要时用 `--config` 指定。
缺配置时返回 `CONFIG_ERROR`（含查找路径），不猜测用户目录。

```jsonc
{
  "roots": [
    {
      "path": "C:/Users/WJY/.skills-manager/skills",
      "label": "central",
      "followSymlinks": true,
      "allowedSymlinkTargets": [
        "C:/Users/WJY/.matlab/agentic-toolkits/matlab/skills-catalog"
      ]
    }
  ],
  "exclude": [
    "grill-with-docs", "handoff", "implement-spec", "to-tickets", "to-spec",
    "tdd", "grill-me", "wait-what", "prototype"
  ],
  // exclude 只移出检索；locate_skill 仍可取路径；@id 不再对外宣传
  "search": {
    "defaultLimit": 5,
    "maxLimit": 15,
    "maxSummaryChars": 240,
    "minScore": 1.5
  },
  "index": {
    "bodyPrefixChars": 2048,
    "maxPrefixLines": 40,
    "maxHeadings": 6,
    "maxTriggerClauses": 12,
    "maxDescriptionChars": 2400,
    "locateDescriptionChars": 2400
  },
  "rules": {
    "zotero-suite": ["zotero", "文献", "论文", "mineru", "笔记", "标签"],
    "ncu-rep-analyzer": ["ncu", "cuda", "核函数", "性能分析", "瓶颈"],
    "nature-figure": ["插图", "配图", "figure", "科研绘图", "论文插图", "scientific figure"]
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

JSONC 解析自实现：字符串感知剥离 `//`、`/* */`、尾逗号；不支持 YAML 配置。

`search.minScore=1.5` 是 BM25F 尺度上的起点；`hint` 不用单一分数，而是双门控 `score>=4.0 && coverage>=0.50` + 长度≥8 + 有效词≥2。用 §5.4 的 30–50 条调参/留出集标定后写死。实测负样本可达 1.40，`hint.minScore=0.5` 会大面积误报，禁止使用。

---

## 5. 索引与检索

### 5.1 字段（复用 lazy-se 的 doc 字段）

| 字段 | 来源 | 权重 | 说明 |
| --- | --- | --- | --- |
| `id` | 规范化 ID | 7 | `mineru-document-extractor` |
| `name` | frontmatter name | 6 | 含原始大小写/空格；`MinerU` 命中 |
| `keywords` | 配置 `rules` | 5 | 人工触发词 |
| `triggers` | description 的 "Use when ..." + 正文 H1/H2 标题 | 5 | 见下方 prefix 语义 |
| `aliases` | **仅配置 `aliases`** | 4 | 不批量填目录名，避免关闭 description 提权 |
| `tags` | 软链目标相对分类路径 / 实体前缀聚类 | 3 | 如 `wireless-communications`、`nature-*`、`cuda-*` |
| `description` | frontmatter | 1.8（无 keywords 时 ×2.5） | 索引上限 2,400 字 |
| `derivedKeywords` | 正文前缀的标题/代码标识（≤32） | keywords × 0.6 | 沿用 lazy-se |
| `derivedAliases` | 正文前缀的 "Use when..." 子句（≤16） | aliases × 0.55 | 沿用 lazy-se |

**`domain` 来源**：软链目标相对 MATLAB 分类根（24 类，100% 可稳定提取）；实体技能按目录名前缀聚类（`nature-*` 17、`cuda-*` 7、`scientific-*` 10 等）；无匹配则 `general`。空查询概览用 `domain` 桶，不用单 root 计数。

**`manualOnly`**：frontmatter `disable-model-invocation: true`（实测 17 个，含 `drawio-skill`/`ask-matt`/`implement`/`teach`/`triage`/`retro`/`wayfinder`）必须解析；`hint` 默认过滤，search 标记，locate 可查。

**Prefix 语义（必须写清，避免“读 4KB = 索引 4KB”的误解）**：

- 每个 `SKILL.md` 最多读取 `maxFrontmatterBytes=8192` + `bodyPrefixChars=2048`（先定界 frontmatter，再读正文前缀；§1.3 的 8 KB 读法是保守近似）。
- 只提取 H1/H2 标题（≤6）与中英触发子句（≤12）进入 `triggers`/`derivedKeywords`/`derivedAliases`。
- **不把整个 prefix 作为评分字段**；不常驻正文；不索引全文。
- §1.3 的 317 ms 是“读 8 KB + 全前缀分词”的保守上界；实际只抽信号，成本更低。
- 边界回归：唯一触发词分别放在 2 KB 后、40 行后、150 token 后，验证是“预期不命中”而不是静默漏召。

**`EXPLICIT_META_FIELDS` 适配**：`hasExplicitMeta` 只看 `keywords`。否则自动填充的 `tags`/`triggers` 会让所有技能都变成“有显式元数据”，description 的 2.5× 提权永远失效。

### 5.2 评分（沿用 lazy-se，不另写全表扫描）

- 复用 `text.ts` / `concepts.ts` / `rank.ts` 的**倒排索引**与字段饱和 TF/IDF；只对命中的候选文档打分，不逐文档全表扫描。
- 参数：TF 封顶 3；IDF `ln(1+(N-df+0.5)/(df+0.5))` 截断 `[0.25,4]`；`coverage^1.3`；exact-ID +40；`query === id` +30；name 命中 +0.45/词（≤3）；短语 +4；负向词硬过滤。
- 适配点：
  - `hasExplicitMeta` 只看 `keywords`；
  - `aliases` 只来自配置，不批量填目录名；
  - `description` 索引上限 2,400；
  - 只保留中英分词与停用词，删除 13 语种/土耳其语词干；
  - concept matcher 改成 `createConceptMatcher(groups)` 工厂，每个 Catalog 独立，避免模块级全局污染。
- `minScore` 不在 `rank.search` 内：Core 的过滤顺序固定为 `评分 → minScore → Top-K`；exact ID 与空查询直通。
- 同分决胜：目录名 ASCII 字典序；冲突记入 `conflicts`。
- `exclude`：普通 search 跳过；`@id` 精确查询仍返回（显式请求）；`locate_skill` 始终可查。

### 5.3 查询与返回

- `-词` 负向；`"短语"` / `'短语'` 短语；`""` / `"*"` 返回概览 `{totalIndexed, domains:[{name,count,sampleIds}], results:[]}`（Top 12–15 桶，约 800 chars）。
- `@id` 仅内部兼容，不再对外宣传；已知 ID 一律走 `locate_skill(id)`（大小写不敏感，支持 dirName，未命中返回 `SKILL_NOT_FOUND` + Top3 建议）。
- `limit` 钳位 1..15，默认 5；`root` 按 label 过滤。
- `search` 返回 `summary` **≤ 240 字**（句边界截断，保留反触发子句与中文片段）；单次 5 条 ≤ 2,000 chars、15 条 ≤ 4,000 chars。
  - `summarize()` 规则：优先取前 1–2 句；若中文触发词/反触发句（`Do not`/`不要`/`反触发`）在更后面，拼接该片段；总长仍 ≤240。
- `locate` 返回完整 `description`（≤ 2,400 字）+ `topLevelDirs`（单层 readdir 的目录名，不递归）；正文由宿主原生读取。
- `manualOnly: true`（frontmatter `disable-model-invocation: true`）的技能：`hint` 默认不推荐；search 结果带标记；locate 仍可查。

### 5.4 检索评估（8 条只是 smoke，不是验收）

正式评估集至少 **30–50 条真实任务**，分 **调参集 / 留出验收集**，覆盖：

- 中文、英文、中英混合、无关键词的自然描述；
- 长 description（`MinerU` 1,588 字）、prefix 边界（2 KB/40 行/150 token 之后）；
- 软链技能与实体技能各若干；
- 负例：闲聊、与库内领域无关、应命中另一技能的近似任务；
- 对比 `metadata-only / 2 KB 信号 / 4 KB 信号` 三档，选择满足目标的最小 prefix。

以下 8 条仅作每次改动的 smoke：

| 类型 | 查询 | 期望 |
| --- | --- | --- |
| 正 | `zotero 批量打标签` | `zotero-suite` |
| 正 | `cuda ncu 性能瓶颈` | `ncu-rep-analyzer` / `cuda-optimizer` / `cuda-debugger` |
| 正 | `matlab 并行 parfor` | `matlab-diagnose-parfor` |
| 正 | `画流程图 mermaid` | `markdown-mermaid-writing` / `drawio-skill` |
| 正 | `中文润色` | `humanizer-zh` |
| 正 | `做 PPT 海报` | `ppt-master` / `pptx-posters` |
| 正 | `论文插图` | `nature-figure` / `scientific-visualization` |
| 正 | `MinerU 解析 PDF` | `mineru-document-extractor` |
| 负 | `今天天气怎么样` | 空或低于阈值 |
| 负 | `帮我订机票` | 空或低于阈值 |
| 负 | `解释一下量子纠缠` | 空或低于阈值 |
| 负 | `写一个快速排序` | 空或低于阈值（除非明确要求本地技能） |
| 负 | `JSON key 排序` | 空或低于阈值（实测 score 4.41 但 coverage 0.22，双门控应拦住） |
| 负 | `Python 快排` | 空或低于阈值（实测 score 3.46、coverage 0.08） |
| 负 | `React useEffect` | 空或低于阈值 |
| 负 | `随便聊聊` | 空或低于阈值 |

`hint` 用同一组正/负样本标定：正样本 Top-1 命中；负样本不输出提示。注意：`rules` 提权的两个技能（zotero/ncu）不能同时作为调参和验收证据，留出集必须包含未提权技能。

---

## 6. 安全边界

### 6.1 路径契约（path-only 的关键）

- `path` / `baseDir` 返回**逻辑路径**（扫描 root 下的路径，如 `C:\Users\WJY\.skills-manager\skills\matlab-analyze-data\SKILL.md`）。
- `realPath` / `realBaseDir` 返回 **realpath**，仅在软链技能且与逻辑路径不同时出现（如 `C:\Users\WJY\.matlab\agentic-toolkits\...\SKILL.md`）。
- 宿主优先读 `path`；若其权限系统按 canonical path 检查而拒绝，再读 `realPath`。
- **两侧都要放行**：中央库 + MATLAB 实库目录。验收必须在至少一个真实受限宿主里分别读取一个实体技能和一个 junction 技能，不能用 PowerShell 直读代替。
- **信任模型**：扫描期白名单只防“意外越界”；路径交出后，若同一用户恶意重定向链接，最终读取由宿主决定。path-only 不承诺抵御同用户恶意竞态；需要该威胁模型时用 OS 沙盒，或恢复“由 Router 读内容”。

### 6.2 硬规则

1. **零写能力**：无写工具、无写 CLI；进程不调用 `writeFile`/`mkdir`/`rename`/`unlink`（测试除外）。
2. **扫描期软链白名单**：
   - `followSymlinks=false`：跳过链接。
   - `true`：`realpath(link)` 必须位于 `realpath(root.path)` 或任一 `allowedSymlinkTargets` 的 `realpath` 内；否则跳过并记 `symlink-outside`。
   - `path.relative` 判定；空串通过；`..` 开头或绝对路径（含跨盘符）拒绝。
   - 目标 ENOENT → `broken-symlink` diagnostic，跳过该技能，不使整个 refresh 失败（实测 8 个 `roadrunner-*`）。
3. **`SKILL.md` 本身**：用 `lstat` 读取；若 `SKILL.md` 是软链，必须单独做 realpath 白名单校验，不能只信技能目录。
3b. **路径字符**：拒绝 `:`（NTFS ADS）、保留设备名段（`CON`/`NUL`/`AUX`/`COM1`…）、首尾/连续 `/`、UNC/盘符前缀；盘符大小写统一后比较。
4. **缓存安全**：键 = `root identity + 逻辑路径`；戳含 `dev:ino:size:mtimeMs:ctimeMs`；缓存只加速，不授权。
   - 返回 Top-K / `locate` 前，对将要返回的记录重新 realpath + 白名单 + stat 校验；失败则失效并重试一次。
   - 因此“热刷新 < 80 ms”只适用于**缓存 realpath、不做全量重验**的 no-op 扫描；每次全量重验 156 个链接约 200 ms，2,000 技能约 1.4–1.7 s。两个指标分开写，不能混用。
5. **无资源读取**：`search`/`locate` 不接受路径参数；只返回索引内技能的逻辑/real path。`read_skill_file` 已删除，路径穿越/二进制/UTF-8/分页等攻击面随之消失。
5b. **`topLevelDirs`**：`locate` 只用单层 `readdir` + `lstat` 列目录名；遇到越界软链目录跳过并记 diagnostic；绝不递归遍历。
6. **扫描上限**：`maxSkillBytes` 128 KB、`maxFrontmatterBytes` 8 KB；`SKILL.md` 解码失败 → `diagnostic` 并跳过。
7. **输入上限**：query ≤ 4,000 字；`hint` 文本 ≤ 8,000 字；MCP 单行输入 ≤ 1 MB。

---

## 7. MCP 规格

### 7.1 工具 schema（2 个，总预算 ≤ 1,200 chars）

```json
[
  {
    "name": "search_skills",
    "description": "Search local skills when a task may need a specialized skill not already in context. Returns id, summary, path, domain, and size; read it natively. For a known id, use locate_skill. If a loaded SKILL.md names another skill, strip `namespace:`/leading `/`/`@`, then use locate_skill or search_skills.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": { "type": "string" },
        "limit": { "type": "integer", "minimum": 1, "maximum": 15 },
        "root": { "type": "string" }
      },
      "required": ["query"],
      "additionalProperties": false
    },
    "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
  },
  {
    "name": "locate_skill",
    "description": "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
    "inputSchema": {
      "type": "object",
      "properties": { "id": { "type": "string" } },
      "required": ["id"],
      "additionalProperties": false
    },
    "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false }
  }
]
```

上述 schema 经 SDK + zod 生成后实测 **1,133 chars**（含 `$schema`）；测试断言 ≤ 1,200。

### 7.2 调用语义

- 成功：`{ content: [{ type: "text", text: "<compact JSON>" }] }`；不启用 `structuredContent`。
- `initialize` 返回：`{ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name, version }, instructions }`。
  - `instructions` ≤ 200 chars：``Load and follow the `skill-router` skill when available; otherwise use `search_skills` and `locate_skill`.``
  - Magpie Library 的 `default` 指令集可一次同步四端；这是无 hook 宿主的主要触发层。
- 业务错误：`{ content: [{type:"text",text:"<JSON 错误体>"}], isError: true }`；错误码：
  `SKILL_NOT_FOUND` / `INVALID_ID` / `INVALID_QUERY` / `CONFIG_ERROR` / `INTERNAL_ERROR`。
- JSON-RPC 错误：`-32601` unknown method（`prompts/list`、`resources/list`、现代 `ping`）；`-32602` unknown tool / 请求 envelope 非法；`-32603` SDK 内部或握手 schema 错误。非法 JSON / JSON-RPC 帧由 SDK transport 静默丢弃，不再返回 `-32700` / `-32600`；无 `-32002` 初始化门禁。
- Legacy `ping` → `{}`；现代 `ping` → `-32601`。
- `notifications/initialized`、`notifications/cancelled` 不回包。
- stdout：SDK transport 负责逐行 framing、单次写入的 `drain` 等待与 `EPIPE` 处理；它不暂停 `stdin`，也不串行化并发 `send()`。工具调用并发由适配层 `Semaphore(32)` 限制。stdin EOF 会中止未完成请求（客户端应在读完响应后再关闭 stdin）。
- **输入/并发上限**：SDK transport 单行上限 1 MB，超限报错并关闭；工具调用由适配层 `Semaphore(32)` 限制。测试覆盖 100 个突发请求、客户端暂停读取、`id:0`、粘包/分块/CRLF、通知无回包、单工具异常不拖死进程。
- **协议版本注意**：OpenCode 的 MCP schema 支持 `legacy`（`initialize`，最高 2025-11-25）、`auto`（先探测 2026-07-28，失败回退）、`2026-07-28`（强制现代协议）。本 server 基于 SDK v2 实现完整双协议栈：现代 `2026-07-28`（`server/discover` + 每请求 `_meta`，无握手）与 legacy `≤ 2025-11-25`（`initialize` 握手），每条连接固定代际。`server/discover` 只列现代版本，legacy 走 `initialize`；现代请求不支持版本 → `-32022`。真实客户端验证：OpenCode legacy/auto/2026-07-28 三模式 `connected`；Codex 0.169、Agy 1.5.24 实际调用 `search_skills` 并返回路径。不能只用自己的读写器互测。
- **响应预算**：默认 5 条结果完整序列化 ≤ 2,000 chars；最大 15 条 ≤ 4,000 chars；断言完整 JSON，不只算 summary。
- `serverInfo.version` 从 `package.json` 单源读取。

---

## 8. CLI 规格

```text
skill-router mcp [--config <path>]
skill-router search "<query>" [-k N] [--root <label>] [--json]
skill-router locate <id> [--json]
skill-router hint "<text>" [--json]     # 供宿主 hook/测试使用
skill-router hint --stdin-hook <codex|agy> [--json]  # stdin JSON，禁止命令行拼用户输入
skill-router status [--json] [--check-hosts]        # 检查每个 root/target 是否可读
```

- 无子命令等同 `mcp`（便于 Magpie 直接挂 `node dist/server.mjs`）。
- `hint` 输出：
  - 文本：`[skill-router] zotero-suite may apply — <≤80 字摘要> — C:/.../SKILL.md`
  - JSON：`{"hits":[{"id","summary","path","score","coverage"}]}`
  - 无命中：空输出，退出码 0。
- `hint` 早退：文本 <8 字、`/` 开头命令、纯寒暄/确认（`继续`/`好的`/`ok`）直接返回；避免每轮 400–500ms 冷启动。
- 可选索引缓存：`%TEMP%\opencode\skill-router\index-cache.json`（约 15ms 读出）；OpenCode 插件走常驻内存，不走 CLI。
- `--stdin-hook` 按宿主协议解析 stdin JSON：Codex `UserPromptSubmit`、Agy `PreInvocation`；不依赖 `"$PROMPT"` 环境变量。
- `status --check-hosts`：对每个 root 与 `allowedSymlinkTargets` 尝试读取一个 `SKILL.md`，输出 `ok/denied/missing`；用于在接入前发现 OpenCode/WorkBuddy 的权限缺口，不修改任何宿主配置。
- `--json` 输出与 MCP 返回体同构。
- 退出码：`0` 成功；`1` 参数错误；`2` 配置/扫描错误。
- 日志只写 stderr；`--json` 时 stdout 只有 JSON。

---

## 9. 测试矩阵

| 文件 | 必测点 |
| --- | --- |
| `config.test.ts` | JSONC 字符串内 `//`、尾逗号、`~`、缺文件 → `CONFIG_ERROR`、非法值、路径展开 |
| `frontmatter.test.ts` | 2–3 层嵌套、行内 JSON、`>`/`>-`/`\|`/`\|-`、空白行、块标量内 `#` 不剥、CRLF、BOM、重复键、缺 description、`disable-model-invocation`、未支持结构 → diagnostic、超 8 KB、中文 SHA-256 保真 |
| `scanner.test.ts` | 多 root、`exclude`、dot 目录、深度、白名单 junction、越界 junction、链式软链、`SKILL.md` 软链、重复 ID、`MinerU`、mtime 不变不重读、broken-symlink 非致命、逻辑路径与 realPath 同时正确、domain 提取 |
| `security.test.ts` | `..`、绝对路径、盘符、UNC、反斜杠、`\0`、`:`/保留设备名（扫描期）、缓存键 `root+logical path` 不碰撞、realpath 失效重试、Top-K 返回前二次校验、topLevelDirs 不跟随越界软链 |
| `search.test.ts` | 30–50 条调参/留出集（中文/英文/混合/无关键词）、8 条 smoke、负例、prefix 边界（2 KB/40 行/150 token 后）、`summary` 240 句边界、domain 桶、`manualOnly` 过滤、`exclude`、空查询概览、5/15 条完整响应预算 |
| `catalog.test.ts` | async refresh + `inflight`（50 并发只扫一次）、TTL、mtime 失效、刷新期间 locate 只见完整快照、被 exclude 仍可 `locate`、status 计数 |
| `hint.test.ts` | 双门控 `score>=4.0 && coverage>=0.5`、负样本 10/10 不触发、`manualOnly` 过滤、早退（<8 字/命令/寒暄）、`--stdin-hook` Codex/Agy JSON、≤80 字摘要、不返回正文 |
| `mcp.test.ts` | SDK v2 双协议栈：legacy 握手/未知版本回落/缺失握手字段兼容、现代 `server/discover`/`_meta` 校验/`-32022`、2 工具 + 注解 + 1,200 chars、legacy `ping`、现代 `ping` → `-32601`、未知工具 `-32602`、工具 schema 校验 → `isError`、非法帧静默丢弃、cancel 无回包、100 突发（≤32 并发）、暂停读取/背压、EPIPE、>1 MB 关闭、stdout 每行一个完整 JSON |
| `cli.test.ts` | `mcp/search/locate/hint/status`、`status --check-hosts`、`--json` 同构、退出码、stderr 不污染 stdout |
| `e2e.test.ts` | spawn `node dist/server.mjs` 完成 legacy initialize → tools/list → search → locate，以及现代 server/discover → tools/list → tools/call；真实 OpenCode legacy/auto/2026-07-28 连接验证，Codex/Agy 实际工具调用各一次 |
| `real-library.test.ts` | 真实库不变量（`indexed === scanned - excluded`、`diagnostics.length === 0`、关键技能存在、逻辑路径与 realPath 均存在）；实体技能 + junction 技能各一；库不存在时 skip |

测试夹具在 `%TEMP%\opencode\skill-router\<case>` 下创建；软链用 `junction`（无需管理员）。

---

## 10. 验收命令与期望

```powershell
cd F:\code\skill-router
npm install
npm test
npm run typecheck
npm run build               # dist/server.mjs + 可选 dist/skill-router.exe

node dist\server.mjs status --json
# 期望：entries=246, scanned=238（8 个 roadrunner 悬空）, indexed=229（238-9）,
#       symlinks=156, broken=8, diagnostics 仅含 broken-symlink, conflicts=[]

node dist\server.mjs status --check-hosts
# 期望：central=ok, matlab-catalog=ok（若 denied，说明宿主/当前用户权限未配好）

node dist\server.mjs search "zotero 批量打标签" -k 5 --json
# 期望：totalIndexed=229, returned<=5, results[0].id="zotero-suite",
#       results[0].path 存在；含 summary/domain；无 body/content/baseDir 字段

node dist\server.mjs locate zotero-suite --json
# 期望：version="2.6.0", path/baseDir 存在, topLevelDirs 含 references, description 完整；无 body

node dist\server.mjs hint "帮我给文献批量打标签"
# 期望：一行 zotero-suite + ≤80 字摘要 + path

node dist\server.mjs hint "今天天气怎么样"
# 期望：空输出，退出码 0

node dist\server.mjs hint "继续"
# 期望：早退，空输出；不启动完整扫描

# 性能门控（进程内由 catalog.test.ts 断言）
Measure-Command { node dist\server.mjs status --json | Out-Null }
# 冷启动 < 1.5 s；进程内冷索引 < 500 ms、热刷新 < 80 ms（缓存 realpath）、heap < 25 MB
```

真实库验收用不变量，不写死精确技能数：`indexed === scanned - excluded`、`diagnostics` 只允许 `broken-symlink`、关键技能存在、逻辑路径与 realPath 均存在。

---

## 11. 审查修订记录

### 11.1 已采纳（@agy-oracle / @oracle）

- **Catalog 全 async + `inflight` 合并锁**；查询/读取前 `await ensureFresh()`；新索引整体原子切换。
- **入口收口**：删除 `mcp-main.ts`；`src/index.ts` 同时承担 MCP 与 CLI，`server.mjs` 与 exe 同源。
- **Frontmatter**：按实测 178 个 metadata、10 个 2–3 层嵌套、2 个行内 JSON、101 折叠 + 4 字面量块重写解析器；描述索引上限 2,400 字。
- **扫描性能**：不在 `refresh()` 遍历 12k+ 附属文件；`locate` 只用单层 `readdir` 返回 `topLevelDirs`，不递归。
- **软链缓存**：缓存键完整路径；`SKILL.md` 用 `lstat`；戳含 dev/ino/size/mtime/ctime；缓存只加速不授权。
- **MCP**：补 `ping`、`-32700/-32600/-32601/-32602/-32603/-32002`、batch 拒绝、cancel 无回包、stdout 背压/EPIPE/EOF flush。（手写实现，已由 11.5 的官方 SDK v2 取代）
- **Magpie/WorkBuddy**：共享单进程为主力接入（`node dist/server.mjs`，`idle=300`）；三端独立进程仅作可选。
- **描述截断**：1,200 → 2,400，保 `MinerU` 中文。
- **概念表**：裁到中英，删除 13 语种/土耳其语词干。
- **License**：若移植 lazy-se 代码，NOTICE 保留 MIT 全文与版权；纯重写也注明灵感来源。

### 11.2 因 path-only 失效

- `read_skill_file` 的 128 KB/分页/二进制/UTF-8/路径穿越/`FILE_TOO_LARGE` 相关问题全部不再适用。
- `load_skill.body`、`bodyStart`、body 常驻内存、正文全量索引相关问题不再适用。
- 文件清单 `files/filesTotal` 上限问题不再适用（`locate` 只返回 `baseDir` + 单层 `topLevelDirs`，不递归）。

### 11.3 保留待办

- OpenCode V2 `editor.add` / `Skill.ID.make` / tool `execute` 返回形态需在 Phase 3 实测。
- Codex portable `plugin.json` + `mcp.json` 与 legacy `.codex-plugin` 二选一，Phase 3 实测。
- Agy `mcp_config.json` 去掉 `cwd` 后跑 `--strict` 验证。
- §13 宿主只读权限需同时放行中央库与 MATLAB 实库目录。

### 11.4 第二轮增量审查（path-only，@agy-oracle + @oracle）

已采纳：

- **阈值量纲**：`hint.minScore=0.5` 是致命错误（负样本可达 1.40）；改为双门控 `score>=4.0 && coverage>=0.50` + 长度≥8 + 有效词≥2；`search.minScore=1.5`；补负样本与 `插图/配图` 别名。
- **Hook 协议**：Agy 无 `UserPromptSubmit`，改 `PreInvocation` + stdin JSON + `injectSteps` + `invocationNum===1`；OpenCode 用 `session.hook("prompt")`（不是 `context`/`tool.execute.before`）；Codex 走 stdin JSON + `trusted_hash`；新增 `hint --stdin-hook <codex|agy>`，禁止 `"$PROMPT"`。
- **hint 性能**：每轮冷启 410–500ms 不可接受；加零 I/O 早退、可选索引缓存/常驻插件；首批只做静态 bootstrap + 工具描述，hook 后置。
- **权限**：OpenCode 补 MATLAB 实库并修 `"action":"grob"` → `"glob"`；WorkBuddy 当前未放行中央库/MATLAB；Codex 显式两条只读路径；Agy 已可读。
- **发现**：`summary` 160 → 240 字（句边界，保留反触发/中文）；`locate` 返回完整 description（≤2,400）与 `topLevelDirs`（单层 readdir，不递归）；空查询返回 `domains` 桶；`@id` 不再对外宣传，已知 ID 走 `locate`。
- **`disable-model-invocation`**：实测 17 个；解析为 `manualOnly`，hint 过滤，search 标记。
- **真实库漂移**：238 有效 + 8 悬空 `roadrunner-*`；新增 `broken-symlink` diagnostic，验收改不变量。
- **MCP**：双协议栈；`initialize.instructions` ≤200 chars；现代 2026-07-28 走 `server/discover` + 每请求 `_meta`（无握手），legacy ≤2025-11-25 走 `initialize`；`server/discover` 只列现代版本；真实 OpenCode legacy/auto/2026-07-28 连接验证。（手写实现；协议层已由 11.5 的官方 SDK v2 取代）
- **路径契约**：同时返回逻辑 `path` 与 `realPath`；宿主两侧权限都放行；验收读实体 + junction 各一。
- **prefix 语义**：只抽取 H1/H2 与触发子句，不把整个 2KB 当评分字段；boundary 回归。
- **评估**：30–50 条调参/留出集，8 条仅 smoke；`rules` 提权技能不能同时做调参和验收证据。
- **缓存**：键 `root+logical path`；戳含 dev/ino/ctime；Top-K/locate 前重验；80ms 与全量重验分开写。
- **MCP 输入/并发**：单行 ≤1MB、in-flight ≤32、输出高水位 pause stdin、100 突发/暂停读取/EPIPE/EOF 测试。（传输细节已由 11.5 取代）
- **搜索复用**：不另写全表扫描；沿用 lazy-se 倒排与饱和 TF/IDF；`hasExplicitMeta` 只看 keywords；concept matcher 改工厂；`minScore` 在 Core 过滤。

仍后置/未实证：

- Agy/Codex/OpenCode 插件清单与 hook 的真实加载行为（Phase 3 原型验证）。
- WorkBuddy 的只读规则落点与 AGENTS.md 位置。
- 宿主原生 read 的审批行为（Codex Windows elevated）需实测。

### 11.5 官方 SDK v2 迁移（2026-12）

为降低手写 JSON-RPC/MCP 的完备性风险，协议层迁移到官方 `@modelcontextprotocol/server@2.4.0`：

- `src/adapters/mcp.ts` 使用 `McpServer` + `registerTool` + `serveStdio` + `StdioServerTransport(maxBufferSize=1MB)`；工具实现、描述、注解、path-only 契约不变。
- 依赖 `@modelcontextprotocol/server@2.4.0` + `zod@4.6.7`；Bun 打包后 `dist/server.mjs` 约 0.90 MB（手写版约 0.10 MB），运行时仍是单文件。
- 行为变化（由 SDK 决定）：工具 schema 校验失败返回 `isError` 工具结果而非 `-32602`；非法 JSON/JSON-RPC 帧被 transport 丢弃而非返回 `-32700`/`-32600`；无 `-32002` 初始化门禁；stdin EOF 中止未完成请求；`ttlMs` 默认 0。
- 适配层保留：`Semaphore(32)` 限制工具调用并发；为只带 `protocolVersion` 的 legacy `initialize` 补默认 `capabilities`/`clientInfo`；`runMcp` 保持原签名并支持自定义流。
- 验证：`tsc` 0；全量 252 tests（251 pass / 1 POSIX skip，其中 `mcp.test.ts` 43 项）；`build` + `build:hosts` 通过；OpenCode `2026-07-28`/`auto`/`legacy` 均 `connected`；Codex 0.169 与 Agy 1.5.24 实际调用 `search_skills` 并拿到路径。

---

## 12. 实施顺序

### Phase 1：Core（TDD）

1. `package.json` / `tsconfig.json` / `.gitignore` / `NOTICE` / `data/aliases.default.json`
2. `frontmatter.ts` + `frontmatter.test.ts`（先红后绿；真实库 178 个 metadata、2 个行内 JSON、10 个嵌套是回归样本）
3. `security.ts` + `security.test.ts`（扫描期软链/缓存）
4. `config.ts` + `config.test.ts`
5. `text.ts` / `concepts.ts` / `rank.ts` + `search.test.ts`（30–50 条调参/留出集 + 8 条 smoke）
6. `scanner.ts` + `scanner.test.ts`（broken-symlink、domain、manualOnly）
7. `catalog.ts`（async + inflight + 原子快照）+ `catalog.test.ts`
8. `hint` 核心（双门控 + 早退）+ `hint.test.ts`
9. `real-library.test.ts`：不变量 + 实体/junction 路径 + 无 body

**Phase 1 门控**：`npm test` 全绿；真实库 `diagnostics` 只允许 `broken-symlink`；进程内冷索引 < 500 ms、缓存热刷新 < 80 ms、heap < 25 MB；留出集正样本 Top-5 达标、负样本不误报；hint 负样本 10/10 不触发。

### Phase 2：MCP + CLI + 分发

10. `mcp.ts` + `mcp.test.ts`（官方 SDK v2 双协议、2 工具、错误/背压矩阵）
11. `cli.ts` + `cli.test.ts`（search/locate/hint/status）
12. `index.ts` 分发
13. `bun build --target=node` → `dist/server.mjs`；Node 26 e2e
14. `bun build --compile` → `dist/skill-router.exe`（可选）
15. `README.md` + `docs/`（快速开始、使用说明、配置、宿主、协议、开发；**不修改**宿主配置）

**Phase 2 门控**：2 工具 schema ≤ 1,200 chars；`prompts/list` 不可用；30–50 条留出集 Top-5 达标、负样本不误报；`server.mjs` 独立运行；search/locate 无 body；`hint` 双门控正/负样本通过。

### Phase 3：三端插件包（后置）

16. `shared/skills/skill-router/SKILL.md`（bootstrap skill）
17. `scripts/build-hosts.ts` + 三端清单
18. Codex 包（portable `plugin.json` + `mcp.json` + `skills/` + `bin/server.mjs`）
19. Agy 包（native `plugin.json` + `mcp_config.json` + `skills/`）
20. OpenCode 包（`Plugin.define` + `ctx.tool.transform` + `ctx.skill.transform`；API 先原型验证）
21. 触发 hook：Codex `UserPromptSubmit`（stdin JSON）、Agy `PreInvocation`（stdin JSON/`injectSteps`）、OpenCode `session.hook("prompt")`；统一 `hint --stdin-hook`，禁止 `"$PROMPT"`

**Phase 3 门控**：三端各能列出 2 个工具；bootstrap skill 可见；`hint` hook 能注入 1 行；中央库未被注册为原生 skills root（首轮 token 不增长）。

### Phase 4：Magpie 接入（另开确认）

22. `magpie library mcp add skill-router ... idle=300`（command: `node`，args: `dist/server.mjs mcp`）
23. 对比首轮上下文 token 与 Prompt Cache；确认后再决定下线 `opencode-lazy-se`。

---

## 13. 宿主插件打包（后置设计）

### 13.1 能力矩阵（已核实）

| 宿主 | 同包 MCP + skill | 机制 | 安装/校验 |
| --- | --- | --- | --- |
| **Codex** | ✅ | 根 `plugin.json`（portable）+ `mcp.json`（`mcpServers`）+ `skills/` | 个人 marketplace + `codex plugin add` |
| **Agy** | ✅ | 原生 `plugin.json` + `mcp_config.json` + `skills/` | `agy plugin validate --strict` + `agy plugin install` |
| **OpenCode V2** | ✅ | 默认导出 `{id, setup}` + `ctx.tool.transform` + `ctx.skill.transform`（`Plugin.define` 只是恒等包装） | 本地包目录直接加入 `plugins`（无需 `bun link`） |

### 13.2 包布局

```text
hosts/codex/                     # 自包含安装源
├─ plugin.json          # $schema agent-plugins 1.0.0 + extensions.com.openai
├─ mcp.json             # type:"stdio", command:"node", args:["${PLUGIN_ROOT}/bin/server.mjs","mcp"]
├─ hooks/hooks.json     # UserPromptSubmit（command 内展开 ${PLUGIN_ROOT}，不传 --config）
├─ config.jsonc         # 仅首次运行种子模板，复制到 ${PLUGIN_DATA}/config.jsonc
├─ bin/server.mjs
└─ skills/skill-router/SKILL.md

hosts/agy/                       # 自包含安装源，可直接从 GitHub tag 安装
├─ plugin.json          # $schema antigravity.google v1（strict 需 logo）
├─ mcp_config.json      # command:"node"，只写 args；tools eager；不写 cwd
├─ hooks.json           # PreInvocation（cwd=plugin root，用相对 bin/server.mjs，不传 --config）
├─ config.jsonc         # 仅首次运行种子模板，复制到 ${PLUGIN_DATA}/config.jsonc
├─ bin/server.mjs
└─ skills/skill-router/SKILL.md

hosts/opencode/                  # 自包含安装源
├─ package.json         # name:"skill-router"，exports["."] -> ./plugin.js
├─ plugin.js            # 默认导出 {id, setup}，内嵌 core + skill
├─ config.jsonc
└─ skills/skill-router/SKILL.md

dist/hosts/{codex,agy,opencode}/ # 上述目录的组装副本
dist/hosts/codex-marketplace/    # .agents/plugins/marketplace.json + plugins/skill-router/
```

### 13.3 读权限（不要注册为原生 skills root）

| 宿主 | 只读权限 | 不要做 |
| --- | --- | --- |
| Codex | `read-only` 已是全盘可读；若用 `[permissions]` profile，加中央库与 MATLAB 实库两条 `= "read"` | 不要把中央库写进 `skills/` |
| Agy | `allowNonWorkspaceAccess: true` + `permissions.allow: ["read_file(C:/.../.skills-manager/skills)", "read_file(C:/Users/WJY/.matlab/agentic-toolkits/matlab/skills-catalog)"]` | 不要用 `--add-dir`（可写 workspace），不要加到 `~/.agents/skills`/`skills.json` |
| OpenCode | 现有 `permissions` 的 `read` + `external_directory` + `glob`，**两条路径都加**；同时修正现有 `"action":"grob"` → `"glob"`（拼写错误会使 glob 规则不生效） | 不要新增指向中央库的 `skills` 数组 |
| WorkBuddy | 当前只放行 `./**` 与 `.workbuddy/.codebuddy/.agents/skills/`；**中央库与 MATLAB 实库都未放行**。需手动加只读规则，否则 path-only 不可用 | 不要把中央库注册成原生 skills root |

**MATLAB 实库目录必须一起放行**：`locate` 返回的 `baseDir`/`realBaseDir` 中，约 148 个 MATLAB 技能落在 `C:\Users\WJY\.matlab\agentic-toolkits\matlab\skills-catalog\...`，只放行 `.skills-manager/skills` 会导致宿主直读失败。若返回的是逻辑路径，宿主按字符串前缀鉴权可能只需中央库规则；但宿主内部 realpath 后仍会命中 `.matlab`，所以**稳妥做法是两条都放行**。

---

## 14. 自动触发设计（技能不在上下文时）

### 14.1 问题

技能正文不在上下文里，模型不知道它存在。没有触发机制，router 永远不会被调用。

### 14.2 四层触发

| 层 | 机制 | 覆盖 | 成本 |
| --- | --- | --- | --- |
| 1 | **bootstrap skill**（常驻宿主技能目录） | 模型看到 name+description，知道“有本地技能库，可搜索” | 首轮 ~60 tokens；正文仅在调用时加载 |
| 2 | **`search_skills` 工具描述 + MCP `initialize.instructions`** | 工具始终可见；描述直接说明何时调用 | ~150 tokens；**主触发器** |
| 3 | **`hint` CLI + 宿主 hook** | 用户回合前做一次快速搜索，命中则注入 1–2 行 | 命中时 ~30–60 tokens；冷启 410–500ms，必须早退/缓存 |
| 4 | **全局规则一行**（AGENTS.md/rules/Magpie default） | 兜底：任务可能需要专门技能时先 search | ~25 tokens |

工具描述 + `instructions` 是主触发器；bootstrap skill 是“知识地图 + 何时不触发”；hint 只解决“模型不知道自己不知道”的冷技能。

### 14.3 Bootstrap skill（唯一常驻技能）

```markdown
---
name: skill-router
description: Discover and route to 230+ local domain skills not already in context, including MATLAB/Simulink, CUDA/NCU profiling, Zotero literature, PDF/OCR (MinerU), Nature paper writing/review/figures, PPT/posters, Mermaid/draw.io diagrams, or any user-named skill. Skip for routine coding or general Q&A.
---

# Skill Router

For side files, read the links inside `SKILL.md`; `locate_skill` gives `topLevelDirs`. Do not recursively glob `**/*`. If unsure, call `search_skills("")` for a domain overview.

## Skill chaining

`skill-router` only returns paths; it does not execute skills, and hosts may not expose a `Skill` tool. After reading a `SKILL.md`, scan its Routing / When NOT to Use / Workflow / REQUIRED sections for other skill ids:

- `use X instead` is a route: switch to X only when the task matches.
- `before` / `after` / `requires` is a dependency: load X when that phase starts, not upfront.
- `manualOnly` skills are not auto-invoked. A subagent needs MCP access or the path passed by its parent.
```

要点：

- description 覆盖高频域（MATLAB/CUDA/Zotero/PDF/MinerU/Nature/PPT/Mermaid），并明确“日常通用问答与常规编码不触发”，避免过宽。
- 正文明确“router 只给路径”，并禁止递归 glob（`ppt-master` 12,915 文件、`cuda-knowledge` 1,227 文件）。
- 不把 238 个技能描述放进宿主目录；只放这一个。首轮成本是按 name+description 计，不是整篇正文。

### 14.4 `hint` 的输出与门控

```text
[skill-router] zotero-suite may apply — Zotero 文献库交互单一入口… — C:/.../zotero-suite/SKILL.md
```

- 双门控：`score >= 4.0 && coverage >= 0.50`；文本长度 ≥8；有效词 ≥2；`manualOnly` 跳过。
- 最多 2 条；每条 `id + ≤80 字摘要 + path`；不输出正文。
- 无命中输出空，退出码 0，宿主 hook 不注入。
- 早退：<8 字、`/` 命令、纯寒暄/确认（`继续`/`好的`/`ok`）直接返回，避免每轮冷启。
- 可选索引缓存 `%TEMP%\opencode\skill-router\index-cache.json`（~15ms）；OpenCode 插件走常驻内存。
- 用“may apply”措辞，避免伪装成系统指令。

### 14.5 宿主接线（Phase 3，协议已核实）

| 宿主 | 触发方式 |
| --- | --- |
| OpenCode | `session.hook("prompt")` 修改 `event.prompt.text`；注意可能影响 Prompt Cache，优先用 MCP `instructions` + 工具描述，hook 作为可选增强 |
| Codex | 插件 `hooks` 的 `UserPromptSubmit`，stdin JSON；`hint --stdin-hook codex`；首次需 `trusted_hash` |
| Agy | `hooks.json` 的 `PreInvocation`，stdin JSON（`lastUserInput`/`invocationNum`），输出 `injectSteps:[{systemMessage:{systemMessage}}]`；`invocationNum` 为 0 起，仅首轮 `0` 注入；`hint --stdin-hook agy` |
| Magpie | 无 hook；`initialize.instructions` + Library `default` 指令集一次同步四端 |
| WorkBuddy | 无 hooks 段；只依赖 bootstrap skill + 工具描述；权限未放行前 path-only 不可用 |

禁止用 `"$PROMPT"` 命令行拼接：Windows 下不展开且有注入风险，一律走 stdin JSON。

### 14.6 可靠性与成本

- 层 1+2 是跨宿主最低保障；层 3 解决“模型不知道自己不知道”的冷技能；层 4 兜底。
- 负样本（天气、订机票、闲聊、技术负例）不触发 hint；正样本 Top-1 命中；`manualOnly` 不推荐。
- hint 每轮冷启 410–500ms 不可接受；首批只做静态 bootstrap + 工具描述，hook 后置并单独测量。
- 不采用 238 个 MCP Prompts / 全量技能描述注入：会重新造成首轮 token 膨胀，且宿主不会自动调用。

### 14.7 为什么 path-only 可行

- 与 `search + load` 同为 **2 次工具回合**；若用 `hint` 给出的路径则只需 1 轮。
- 原生 read 可分段：56.6KB 的技能先读前 150 行（~1,500 tokens），误选时 0 body token，对 65.5K 窗口明显更友好。
- 不保留 `read_skill_file` 逃生口：保留会把路径穿越/ADS/二进制/分页/`FILE_TOO_LARGE` 全套负担带回来，schema 也会超 1,200；根因是宿主静态权限，应由文档 + 验收一次配好。
- `locate` 的 `topLevelDirs` 只做单层 readdir，避免模型对 12k 文件技能递归 glob。

---

## 15. 明确不做

- 不返回任何文件内容；不实现 `read_skill_file`；不列附件清单。
- 不做文件监听、数据库、向量检索、MCP Prompts/Resources。
- 不把中央库注册为宿主原生 skills root。
- 不在首批接入 Magpie 或下线 `opencode-lazy-se`（Phase 4 另开）。
- 不修改任何宿主配置或 `C:\Users\WJY\.skills-manager\skills\`。
