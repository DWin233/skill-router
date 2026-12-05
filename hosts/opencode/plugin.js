// src/hosts/opencode.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { fileURLToPath } from "node:url";

// src/core/config.ts
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

class ConfigError extends Error {
  code = "CONFIG_ERROR";
  constructor(message, options) {
    super(message, options);
    this.name = "ConfigError";
  }
}
var DEFAULT_CONFIG_RELATIVE = path.join(".config", "skill-router", "config.jsonc");
function defaultConfigPath() {
  return path.join(os.homedir(), DEFAULT_CONFIG_RELATIVE);
}
function expandHome(input) {
  if (input === "~")
    return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}
function resolveFrom(input, base) {
  const expanded = expandHome(input);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}
function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
function parseJsonc(text) {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const withoutComments = stripComments(source);
  const withoutTrailingCommas = stripTrailingCommas(withoutComments);
  try {
    return JSON.parse(withoutTrailingCommas);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid JSONC: ${detail}`, { cause: err });
  }
}
function stripComments(source) {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== `
` && source[i] !== "\r")
        i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        throw new ConfigError("Invalid JSONC: unterminated block comment");
      }
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
function stripTrailingCommas(source) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0;i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      out += ch;
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < source.length && isJsonWhitespace(source[j]))
        j++;
      if (source[j] === "}" || source[j] === "]")
        continue;
    }
    out += ch;
  }
  return out;
}
function isJsonWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === `
` || ch === "\r";
}
function pluginDataConfigPath(env) {
  const data = env.PLUGIN_DATA?.trim();
  if (!data)
    return null;
  return path.join(resolveFrom(data, process.cwd()), "config.jsonc");
}
function resolveConfigPath(explicitPath, env = process.env) {
  const explicit = explicitPath?.trim();
  if (explicit) {
    const resolved = resolveFrom(explicit, process.cwd());
    return isFile(resolved) ? resolved : null;
  }
  const fromEnv = env.SKILL_ROUTER_CONFIG?.trim();
  if (fromEnv) {
    const resolved = resolveFrom(fromEnv, process.cwd());
    return isFile(resolved) ? resolved : null;
  }
  const pluginDataConfig = pluginDataConfigPath(env);
  if (pluginDataConfig) {
    return isFile(pluginDataConfig) ? pluginDataConfig : null;
  }
  const fallback = defaultConfigPath();
  return isFile(fallback) ? fallback : null;
}
function seedPluginDataConfig(env = process.env, templatePath) {
  const target = pluginDataConfigPath(env);
  if (!target)
    return null;
  if (isFile(target))
    return target;
  if (!templatePath || !isFile(templatePath))
    return null;
  let template;
  try {
    template = readFileSync(templatePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot read config template ${templatePath}: ${detail}`, { cause: err });
  }
  try {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, template, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST")
      return target;
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot seed config file ${target}: ${detail}`, { cause: err });
  }
  return target;
}
function missingConfigMessage(explicitPath, env, templatePath) {
  const candidates = [];
  const explicit = explicitPath?.trim();
  if (explicit)
    candidates.push(`- ${resolveFrom(explicit, process.cwd())} (explicit)`);
  const fromEnv = env.SKILL_ROUTER_CONFIG?.trim();
  if (fromEnv)
    candidates.push(`- ${resolveFrom(fromEnv, process.cwd())} (SKILL_ROUTER_CONFIG)`);
  const pluginDataConfig = pluginDataConfigPath(env);
  if (pluginDataConfig)
    candidates.push(`- ${pluginDataConfig} (PLUGIN_DATA)`);
  else
    candidates.push(`- ${defaultConfigPath()} (default)`);
  const lines = [
    `Config file not found. Searched:`,
    ...candidates,
    `Pass --config <path> or set SKILL_ROUTER_CONFIG.`
  ];
  if (templatePath && !explicit && !fromEnv && isFile(templatePath)) {
    lines.push(`Seed template: ${templatePath}`);
  }
  return lines.join(`
`);
}
function loadConfig(explicitPath, env = process.env, templatePath) {
  if (!explicitPath?.trim() && !env.SKILL_ROUTER_CONFIG?.trim()) {
    seedPluginDataConfig(env, templatePath);
  }
  const configPath = resolveConfigPath(explicitPath, env);
  if (!configPath) {
    throw new ConfigError(missingConfigMessage(explicitPath, env, templatePath));
  }
  let text;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot read config file ${configPath}: ${detail}`, { cause: err });
  }
  let parsed;
  try {
    parsed = parseJsonc(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid config file ${configPath}: ${detail}`, { cause: err });
  }
  const root = asObject(parsed, "config");
  const configDir = path.dirname(configPath);
  return {
    roots: parseRoots(root.roots, configDir),
    exclude: parseStringArray(root.exclude, "config.exclude"),
    search: parseSearch(root.search),
    index: parseIndex(root.index),
    rules: parseRules(root.rules),
    aliases: parseAliases(root.aliases),
    limits: parseLimits(root.limits),
    hint: parseHint(root.hint),
    configPath
  };
}
function asObject(value, where) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${where} must be an object`);
  }
  return value;
}
function optionalObject(value, where) {
  return value === undefined ? {} : asObject(value, where);
}
function readNumber(source, key, where, fallback, options) {
  const value = source[key];
  if (value === undefined)
    return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${where}.${key} must be a finite number`);
  }
  let n = options.integer ? Math.trunc(value) : value;
  if (n < options.min)
    n = options.min;
  if (n > options.max)
    n = options.max;
  return n;
}
function readBoolean(source, key, where, fallback) {
  const value = source[key];
  if (value === undefined)
    return fallback;
  if (typeof value !== "boolean") {
    throw new ConfigError(`${where}.${key} must be a boolean`);
  }
  return value;
}
function parseStringArray(value, where) {
  if (value === undefined)
    return [];
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where} must be an array of strings`);
  }
  const out = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      throw new ConfigError(`${where}[${index}] must be a string`);
    }
    const trimmed = item.trim();
    if (trimmed)
      out.push(trimmed);
  }
  return out;
}
function parseRoots(value, configDir) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError("config.roots must be a non-empty array");
  }
  const roots = value.map((entry, index) => {
    const where = `config.roots[${index}]`;
    const obj = asObject(entry, where);
    if (typeof obj.path !== "string" || obj.path.trim() === "") {
      throw new ConfigError(`${where}.path must be a non-empty string`);
    }
    const rootPath = resolveFrom(obj.path.trim(), configDir);
    let label;
    if (obj.label === undefined) {
      label = path.basename(rootPath) || rootPath;
    } else {
      if (typeof obj.label !== "string" || obj.label.trim() === "") {
        throw new ConfigError(`${where}.label must be a non-empty string`);
      }
      label = obj.label.trim();
    }
    const followSymlinks = obj.followSymlinks === undefined ? true : readBoolean(obj, "followSymlinks", where, true);
    const allowedSymlinkTargets = parseStringArray(obj.allowedSymlinkTargets, `${where}.allowedSymlinkTargets`).map((target) => resolveFrom(target, configDir));
    return { path: rootPath, label, followSymlinks, allowedSymlinkTargets };
  });
  const labels = new Set;
  for (const root of roots) {
    if (labels.has(root.label)) {
      throw new ConfigError(`config.roots labels must be unique (duplicate: ${root.label})`);
    }
    labels.add(root.label);
  }
  return roots;
}
function parseSearch(value) {
  const source = optionalObject(value, "config.search");
  const maxLimit = readNumber(source, "maxLimit", "config.search", 15, {
    min: 1,
    max: 15,
    integer: true
  });
  return {
    defaultLimit: readNumber(source, "defaultLimit", "config.search", 5, {
      min: 1,
      max: maxLimit,
      integer: true
    }),
    maxLimit,
    maxSummaryChars: readNumber(source, "maxSummaryChars", "config.search", 240, {
      min: 1,
      max: 1e5,
      integer: true
    }),
    minScore: readNumber(source, "minScore", "config.search", 1.5, {
      min: 0,
      max: 1e9
    })
  };
}
function parseIndex(value) {
  const source = optionalObject(value, "config.index");
  return {
    bodyPrefixChars: readNumber(source, "bodyPrefixChars", "config.index", 2048, {
      min: 0,
      max: 1048576,
      integer: true
    }),
    maxPrefixLines: readNumber(source, "maxPrefixLines", "config.index", 40, {
      min: 0,
      max: 1e5,
      integer: true
    }),
    maxHeadings: readNumber(source, "maxHeadings", "config.index", 6, {
      min: 0,
      max: 1000,
      integer: true
    }),
    maxTriggerClauses: readNumber(source, "maxTriggerClauses", "config.index", 12, {
      min: 0,
      max: 1e4,
      integer: true
    }),
    maxDescriptionChars: readNumber(source, "maxDescriptionChars", "config.index", 2400, {
      min: 0,
      max: 1e6,
      integer: true
    }),
    locateDescriptionChars: readNumber(source, "locateDescriptionChars", "config.index", 2400, { min: 0, max: 1e6, integer: true })
  };
}
function parseLimits(value) {
  const source = optionalObject(value, "config.limits");
  return {
    maxDepth: readNumber(source, "maxDepth", "config.limits", 4, {
      min: 1,
      max: 64,
      integer: true
    }),
    maxSkills: readNumber(source, "maxSkills", "config.limits", 2000, {
      min: 1,
      max: 1e6,
      integer: true
    }),
    maxSkillBytes: readNumber(source, "maxSkillBytes", "config.limits", 131072, {
      min: 1,
      max: 1073741824,
      integer: true
    }),
    maxFrontmatterBytes: readNumber(source, "maxFrontmatterBytes", "config.limits", 8192, {
      min: 1,
      max: 1073741824,
      integer: true
    }),
    refreshTtlMs: readNumber(source, "refreshTtlMs", "config.limits", 30000, {
      min: 0,
      max: 31536000000,
      integer: true
    })
  };
}
function parseHint(value) {
  const source = optionalObject(value, "config.hint");
  return {
    enabled: readBoolean(source, "enabled", "config.hint", true),
    limit: readNumber(source, "limit", "config.hint", 2, {
      min: 1,
      max: 15,
      integer: true
    }),
    minScore: readNumber(source, "minScore", "config.hint", 4, {
      min: 0,
      max: 1e9
    }),
    minCoverage: readNumber(source, "minCoverage", "config.hint", 0.5, {
      min: 0,
      max: 1
    }),
    minQueryChars: readNumber(source, "minQueryChars", "config.hint", 8, {
      min: 0,
      max: 1e5,
      integer: true
    }),
    minQueryTerms: readNumber(source, "minQueryTerms", "config.hint", 2, {
      min: 0,
      max: 1000,
      integer: true
    }),
    maxSummaryChars: readNumber(source, "maxSummaryChars", "config.hint", 80, {
      min: 1,
      max: 1e5,
      integer: true
    }),
    earlyExit: readBoolean(source, "earlyExit", "config.hint", true)
  };
}
function parseRules(value) {
  if (value === undefined)
    return {};
  const source = asObject(value, "config.rules");
  const out = {};
  for (const [key, item] of Object.entries(source)) {
    if (!Array.isArray(item)) {
      throw new ConfigError(`config.rules.${key} must be an array of strings`);
    }
    const words = [];
    for (const [index, entry] of item.entries()) {
      if (typeof entry !== "string") {
        throw new ConfigError(`config.rules.${key}[${index}] must be a string`);
      }
      const trimmed = entry.trim();
      if (trimmed)
        words.push(trimmed);
    }
    Object.defineProperty(out, key, {
      value: words,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}
function parseAliases(value) {
  if (value === undefined)
    return [];
  if (!Array.isArray(value)) {
    throw new ConfigError("config.aliases must be an array of string arrays");
  }
  const out = [];
  for (const [index, group] of value.entries()) {
    if (!Array.isArray(group)) {
      throw new ConfigError(`config.aliases[${index}] must be an array of strings`);
    }
    const words = [];
    for (const [itemIndex, item] of group.entries()) {
      if (typeof item !== "string") {
        throw new ConfigError(`config.aliases[${index}][${itemIndex}] must be a string`);
      }
      const trimmed = item.trim();
      if (trimmed)
        words.push(trimmed);
    }
    if (words.length > 0)
      out.push(words);
  }
  return out;
}

// src/core/catalog.ts
import fs2 from "node:fs";
import path4 from "node:path";

// data/aliases.default.json
var aliases_default_default = [
  ["论文", "文献", "paper", "papers", "citation", "文献库", "zotero"],
  ["插图", "配图", "figure", "figures", "科研绘图", "论文插图", "scientific figure"],
  ["性能", "性能分析", "瓶颈", "performance", "profiling", "profile", "优化"],
  ["并行", "parfor", "parallel", "并行计算", "并发"],
  ["润色", "改写", "humanize", "humanizer", "polish", "rewrite"],
  ["流程图", "mermaid", "diagram", "flowchart", "画流程图"],
  ["幻灯片", "ppt", "pptx", "海报", "poster", "演示文稿", "presentation"],
  ["解析", "pdf", "ocr", "extract", "提取", "mineru", "document"],
  ["标签", "tag", "tags", "tagging", "打标签", "批量"],
  ["测试", "test", "testing", "unit test", "单元测试"],
  ["调试", "debug", "debugging", "troubleshoot", "排错"],
  ["文档", "documentation", "docs", "readme", "手册"],
  ["部署", "deploy", "deployment", "release", "上线"],
  ["数据库", "database", "sql", "db", "数据存储"],
  ["接口", "api", "endpoint", "rest", "接口服务"],
  ["前端", "frontend", "front-end", "web", "网页"],
  ["后端", "backend", "server", "服务端"],
  ["设计", "design", "ui", "ux", "界面设计"],
  ["内存", "memory", "ram", "heap", "内存使用"],
  ["网络", "network", "networking", "网络连接"],
  ["自动化", "automation", "automate", "自动执行"],
  ["计划", "plan", "planning", "roadmap", "规划"],
  ["分析", "analysis", "analyze", "research", "调查"],
  ["迁移", "migration", "migrate", "upgrade", "升级迁移"],
  ["集成", "integration", "integrate", "整合", "对接"],
  ["版本控制", "git", "commit", "version control", "提交"],
  ["搜索", "search", "find", "retrieval", "检索", "查找"],
  ["重构", "refactor", "refactoring", "代码整理"],
  ["翻译", "translation", "translate", "i18n", "多语言"],
  ["构建", "build", "compile", "编译", "打包"],
  ["监控", "monitoring", "metrics", "可观测性"],
  ["无障碍", "accessibility", "a11y", "可访问性"],
  ["架构", "architecture", "system design", "系统架构"],
  ["隐私", "privacy", "data protection", "数据保护"],
  ["质量", "quality", "qa", "quality assurance", "质量保证"],
  ["配置", "configuration", "config", "settings", "参数"],
  ["缓存", "cache", "caching", "高速缓存"],
  ["插件", "plugin", "plugins", "extension", "扩展"],
  ["权限", "permission", "permissions", "authorization", "访问权限"],
  ["压缩", "compaction", "compact", "上下文压缩"],
  ["界面", "gui", "tui", "user interface", "用户界面"],
  ["编排", "orchestration", "multi-agent", "subagent", "多智能体"],
  ["数理", "matlab", "simulink", "数值计算"],
  ["cuda", "ncu", "nsight", "核函数", "gpu"],
  ["中文", "chinese", "zh", "汉语"],
  ["写作", "writing", "write", "撰写"],
  ["教学", "teach", "tutorial", "教程"],
  ["安全", "security", "secure", "信息安全"],
  ["点云", "point cloud", "point clouds", "point-cloud", "激光扫描"],
  ["配准", "registration", "register", "align", "alignment", "对齐"],
  ["图像增强", "image enhancement", "enhance image", "enhancement", "图像处理"],
  ["技能", "skill", "skills", "agent skill"],
  ["创建", "create", "creating", "new", "新建", "生成"],
  ["核验", "校验", "verify", "verification", "validate", "validation", "检查"],
  ["参考文献", "reference", "references", "bibliography", "文献列表"],
  ["示意图", "schematic", "schematics", "diagram", "图表", "图示"],
  ["科研", "scientific", "research", "science", "学术"],
  ["帮助", "help", "帮助文档", "help text", "使用说明"]
];

// src/core/text.ts
var STOP_WORDS = new Set(("a an and are as at be by can do for from has have how i in is it its of on or our please " + "some that the their this to use using want what when where which with would you your " + "perform full complete not no any only must never does out after before still without same " + "other both each every about over under between through should could will might just also " + "then than into onto upon may more most very here there these those such own too now why " + "who whom whose been being was were had did done " + "的 了 和 与 或 在 是 我 你 他 她 它 们 请 帮 帮忙 做 用 要 想 需要 可以 如何 怎么 怎样 " + "什么 哪些 这个 那个 这些 那些 一个 一些 以及 还有 就 也 都 很 把 被 给 对 从 到 为 " + "吗 呢 吧 啊 呀 嘛 哦 嗯 一下 进行 使用 通过 关于 对于").split(/\s+/).filter(Boolean));
var TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
var HAN = /[\p{Script=Han}\u3400-\u9fff]/u;
var MAX_TOKENS = 150;
function fold(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/ß/g, "ss").replace(/ı/g, "i").replace(/đ/g, "d").replace(/ё/g, "е").normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC");
}
var zhSegmenter;
function getZhSegmenter() {
  if (zhSegmenter !== undefined)
    return zhSegmenter;
  try {
    const ctor = Intl.Segmenter;
    zhSegmenter = typeof ctor === "function" ? new ctor("zh", { granularity: "word" }) : null;
  } catch {
    zhSegmenter = null;
  }
  return zhSegmenter;
}
function isSingleHan(token) {
  return token.length > 0 && HAN.test(token) && [...token].length === 1;
}
function pushToken(out, token) {
  if (!token)
    return;
  if (token.length > 1 || HAN.test(token))
    out.push(token);
}
function tokenize(text, opts = {}) {
  const keepStop = opts.keepStop === true;
  const maxTokens = Math.max(1, Math.floor(opts.maxTokens ?? MAX_TOKENS));
  const pre = String(text ?? "").replace(/([\p{Ll}\p{N}]\p{M}*)(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu}+\p{M}*)(\p{Lu}\p{Ll})/gu, "$1 $2");
  const source = fold(pre);
  if (!source)
    return [];
  const out = [];
  if (HAN.test(source)) {
    const segmenter = getZhSegmenter();
    if (segmenter) {
      const words = [];
      for (const entry of segmenter.segment(source)) {
        if (entry.isWordLike === false)
          continue;
        for (const match of entry.segment.matchAll(TOKEN_RE))
          words.push(match[0]);
      }
      for (let i = 0;i < words.length; i++) {
        const word = words[i] ?? "";
        pushToken(out, word);
        const next = words[i + 1];
        if (next && isSingleHan(word) && isSingleHan(next))
          pushToken(out, `${word}${next}`);
      }
    } else {
      for (const match of source.matchAll(TOKEN_RE)) {
        const run = match[0];
        const chars = [...run];
        if (HAN.test(run) && chars.length > 2) {
          for (let i = 0;i < chars.length - 1; i++)
            pushToken(out, `${chars[i]}${chars[i + 1]}`);
        } else {
          pushToken(out, run);
        }
      }
    }
  } else {
    for (const match of source.matchAll(TOKEN_RE))
      pushToken(out, match[0]);
  }
  const filtered = keepStop ? out : out.filter((token) => !STOP_WORDS.has(token));
  return filtered.slice(0, maxTokens);
}
var MAX_POSITIVE_TERMS = 32;
var MAX_NEGATIVE_TERMS = 12;
var MAX_PHRASES = 6;
var ID_RE = /^[a-z0-9][a-z0-9-]*$/;
function parseQuery(q, matcher) {
  const raw = typeof q === "string" ? q : String(q ?? "");
  const positiveParts = [];
  const negativeParts = [];
  const phrases = [];
  let explicitId;
  const re = /(-?)"([^"]*)"|(-?)'([^']*)'|(\S+)/g;
  for (const match of raw.matchAll(re)) {
    const doubleQuoted = match[2] !== undefined;
    const singleQuoted = match[4] !== undefined;
    const quoted = doubleQuoted || singleQuoted;
    let text = (doubleQuoted ? match[2] : singleQuoted ? match[4] : match[5]) ?? "";
    let negative = (match[1] ?? match[3] ?? "") === "-";
    if (!quoted) {
      if (text === "*")
        continue;
      if (text === "-")
        continue;
      if (text.startsWith("-") && text.length > 1) {
        negative = true;
        text = text.slice(1);
      }
    }
    if (!text)
      continue;
    if (!negative && !quoted && text.startsWith("@")) {
      const id = fold(text.slice(1)).replace(/^[^a-z0-9]+/, "").replace(/[^a-z0-9-]+$/, "");
      if (ID_RE.test(id)) {
        explicitId = id;
        continue;
      }
    }
    if (negative) {
      negativeParts.push(text);
      continue;
    }
    if (quoted)
      phrases.push(fold(text).trim());
    positiveParts.push(text);
  }
  const positiveText = positiveParts.join(" ");
  const basePositive = tokenize(positiveText);
  let positive = basePositive;
  if (matcher) {
    const expanded = new Set(basePositive);
    for (const token of basePositive) {
      for (const alias of matcher.expand(token)) {
        for (const term of tokenize(alias))
          expanded.add(term);
      }
    }
    for (const key of matcher.match(positiveText)) {
      for (const alias of matcher.expand(key)) {
        for (const term of tokenize(alias))
          expanded.add(term);
      }
    }
    positive = [...expanded];
  }
  const negative = tokenize(negativeParts.join(" "));
  return {
    positive: positive.slice(0, MAX_POSITIVE_TERMS),
    negative: negative.slice(0, MAX_NEGATIVE_TERMS),
    phrases: phrases.filter(Boolean).slice(0, MAX_PHRASES),
    ...explicitId === undefined ? {} : { explicitId },
    raw
  };
}
function splitSentences(text) {
  const sentences = [];
  let start = 0;
  for (let i = 0;i < text.length; i++) {
    const ch = text[i] ?? "";
    let boundary = "。！？!?;".includes(ch);
    if (!boundary && ch === ".") {
      const next = text[i + 1];
      boundary = next === undefined || next === " ";
    }
    if (!boundary)
      continue;
    let end = i + 1;
    while (end < text.length && text[end] === " ")
      end++;
    const value = text.slice(start, end).trim();
    if (value)
      sentences.push({ text: value, start, end });
    start = end;
    i = end - 1;
  }
  if (start < text.length) {
    const value = text.slice(start).trim();
    if (value)
      sentences.push({ text: value, start, end: text.length });
  }
  return sentences;
}
function clip(value, maxChars) {
  if (maxChars <= 0)
    return "";
  const chars = [...value];
  if (chars.length <= maxChars)
    return value;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}
function isValuable(text) {
  if (HAN.test(text))
    return true;
  return /\b(?:do not|don'?t|never|avoid|not for|not intended)\b/i.test(text) || /不要|反触发|不适用|禁止|不可|勿/.test(text);
}
function summarize(description, maxChars) {
  const max = Math.max(0, Math.floor(maxChars));
  if (max === 0)
    return "";
  const clean = String(description ?? "").replace(/\s+/g, " ").trim();
  if (!clean)
    return "";
  if (clean.length <= max)
    return clean;
  const sentences = splitSentences(clean);
  let out = "";
  let last = -1;
  for (let i = 0;i < sentences.length; i++) {
    const sentence = sentences[i];
    if (!sentence)
      break;
    const addition = out ? ` ${sentence.text}` : sentence.text;
    if (out.length + addition.length > max)
      break;
    out += addition;
    last = i;
  }
  if (!out)
    return clip(clean, max);
  for (let i = last + 1;i < sentences.length; i++) {
    const sentence = sentences[i];
    if (!sentence || !isValuable(sentence.text))
      continue;
    const separator = " …";
    const room = max - out.length - separator.length;
    if (room < 4)
      break;
    const fragment = clip(sentence.text, room);
    if (!fragment)
      break;
    out = `${out}${separator}${fragment}`;
    break;
  }
  return out.length > max ? clip(out, max) : out;
}

// src/core/concepts.ts
var DEFAULT_GROUPS = aliases_default_default.map((row) => row.map((value) => String(value)));
var WORD = /[\p{L}\p{M}\p{N}]/u;
var HAN2 = /[\p{Script=Han}\u3400-\u9fff]/u;
function normalizeGroups(raw) {
  const result = [];
  for (const row of raw) {
    if (!Array.isArray(row))
      continue;
    const aliases = [];
    const seen = new Set;
    for (const value of row) {
      const alias = fold(String(value)).trim();
      if (!alias || seen.has(alias))
        continue;
      seen.add(alias);
      aliases.push(alias);
    }
    if (!aliases.length)
      continue;
    result.push({ key: aliases[0] ?? "", aliases });
  }
  return result;
}
function containsAlias(text, alias) {
  if (!alias)
    return false;
  const asian = HAN2.test(alias);
  let from = 0;
  while (from <= text.length - alias.length) {
    const at = text.indexOf(alias, from);
    if (at === -1)
      return false;
    if (asian)
      return true;
    const before = at > 0 ? text.at(at - 1) ?? "" : "";
    const after = at + alias.length < text.length ? text.at(at + alias.length) ?? "" : "";
    if (!WORD.test(before) && !WORD.test(after))
      return true;
    from = at + 1;
  }
  return false;
}
function createConceptMatcher(rawGroups) {
  const groups = normalizeGroups(rawGroups);
  const byAlias = new Map;
  groups.forEach((group, index) => {
    for (const alias of group.aliases) {
      if (!byAlias.has(alias))
        byAlias.set(alias, index);
    }
  });
  function match(text) {
    const source = fold(text);
    if (!source)
      return [];
    const found = [];
    for (const group of groups) {
      if (group.aliases.some((alias) => containsAlias(source, alias)))
        found.push(group.key);
    }
    return found;
  }
  function expand(term) {
    const folded = fold(term).trim();
    if (!folded)
      return [];
    const direct = byAlias.get(folded);
    if (direct !== undefined)
      return groups[direct]?.aliases.slice() ?? [folded];
    const keys = match(folded);
    if (!keys.length)
      return [folded];
    const out = new Set([folded]);
    for (const key of keys) {
      const index = byAlias.get(key);
      if (index === undefined)
        continue;
      for (const alias of groups[index]?.aliases ?? [])
        out.add(alias);
    }
    return [...out];
  }
  return { expand, match };
}
function defaultConceptGroups() {
  return DEFAULT_GROUPS.map((row) => [...row]);
}

// src/core/rank.ts
var FIELD_LIST = [
  "id",
  "name",
  "keywords",
  "triggers",
  "aliases",
  "tags",
  "description",
  "derivedKeywords",
  "derivedAliases"
];
var BASE_WEIGHTS = {
  id: 7,
  name: 6,
  keywords: 5,
  triggers: 5,
  aliases: 4,
  tags: 3,
  description: 1.8,
  derivedKeywords: 3,
  derivedAliases: 2.2
};
var CONCEPT_PREFIX = "~";
var DEFAULT_MIN_SCORE = 1.5;
var DEFAULT_MAX_DESCRIPTION_CHARS = 2400;
var FIELD_TOKEN_LIMIT = 150;
function fieldValue(doc, field, maxDescriptionChars) {
  if (field === "id")
    return doc.id ?? "";
  if (field === "name")
    return doc.name ?? "";
  if (field === "description")
    return (doc.description ?? "").slice(0, maxDescriptionChars);
  const values = doc[field];
  if (!Array.isArray(values))
    return "";
  return values.map((value) => String(value)).join(" ");
}
function createSearchIndex(docs, options = {}) {
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const maxDescriptionChars = Math.max(0, Math.floor(options.maxDescriptionChars ?? DEFAULT_MAX_DESCRIPTION_CHARS));
  const matcher = options.matcher ?? createConceptMatcher(defaultConceptGroups());
  const rawEntries = [];
  const postings = new Map;
  const byId = new Map;
  const df = new Map;
  const sumLength = {};
  const nonEmpty = {};
  for (const field of FIELD_LIST) {
    sumLength[field] = 0;
    nonEmpty[field] = 0;
  }
  for (let i = 0;i < docs.length; i++) {
    const doc = docs[i];
    if (!doc)
      continue;
    byId.set(fold(doc.id), i);
    const stats = {};
    const bag = new Set;
    const textParts = [];
    for (const field of FIELD_LIST) {
      const input = fieldValue(doc, field, maxDescriptionChars);
      textParts.push(input);
      const terms = tokenizeField(input);
      const counts = new Map;
      for (const term of terms)
        counts.set(term, Math.min(3, (counts.get(term) ?? 0) + 1));
      const keys = matcher.match(input);
      for (const key of keys) {
        const token = `${CONCEPT_PREFIX}${key}`;
        if (!counts.has(token))
          counts.set(token, 1);
      }
      const len = terms.length + keys.length;
      stats[field] = { tf: counts, len };
      if (counts.size > 0) {
        sumLength[field] += len;
        nonEmpty[field] += 1;
      }
      for (const term of counts.keys())
        bag.add(term);
    }
    for (const term of bag) {
      let list = postings.get(term);
      if (!list) {
        list = [];
        postings.set(term, list);
      }
      list.push(i);
      df.set(term, (df.get(term) ?? 0) + 1);
    }
    rawEntries.push({ doc, stats, text: fold(textParts.join(" ")) });
  }
  const n = Math.max(1, rawEntries.length);
  const idf = new Map;
  for (const [token, count] of df) {
    const value = Math.log(1 + (n - count + 0.5) / (count + 0.5));
    idf.set(token, Math.max(0.25, Math.min(4, value)));
  }
  const avg = {};
  for (const field of FIELD_LIST) {
    avg[field] = Math.max(1, sumLength[field] / Math.max(1, nonEmpty[field]));
  }
  const entries = rawEntries.map(({ doc, stats, text }) => {
    const hasKeywords = stats.keywords.tf.size > 0;
    const strengths = new Map;
    for (const field of FIELD_LIST) {
      const weight = field === "description" && !hasKeywords ? BASE_WEIGHTS.description * 2.5 : BASE_WEIGHTS[field];
      if (weight <= 0)
        continue;
      const { tf, len } = stats[field];
      if (tf.size === 0)
        continue;
      const denomBase = 1.2 * (0.25 + 0.75 * len / (avg[field] ?? 1));
      const nameField = field === "name";
      for (const [token, freq] of tf) {
        const value = weight * (freq / (freq + denomBase)) * (idf.get(token) ?? 1);
        const existing = strengths.get(token);
        if (existing) {
          existing.score += value;
          if (nameField)
            existing.name = true;
        } else {
          strengths.set(token, { score: value, name: nameField });
        }
      }
    }
    return { doc, strengths, text };
  });
  return { entries, postings, byId, matcher, minScore };
}
function tokenizeField(value) {
  if (!value)
    return [];
  return tokenize(value, { maxTokens: FIELD_TOKEN_LIMIT });
}
function searchIndex(index, query, opts = {}) {
  const rawQuery = typeof query === "string" ? query : String(query ?? "");
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed === "*")
    return [];
  const parsed = parseQuery(rawQuery);
  const terms = [...parsed.positive];
  for (const key of index.matcher.match(trimmed)) {
    const token = `${CONCEPT_PREFIX}${key}`;
    if (!terms.includes(token))
      terms.push(token);
  }
  const negatives = new Set(parsed.negative);
  for (const key of index.matcher.match(parsed.negative.join(" "))) {
    negatives.add(`${CONCEPT_PREFIX}${key}`);
  }
  const candidates = new Set;
  for (const term of terms) {
    for (const id of index.postings.get(term) ?? [])
      candidates.add(id);
  }
  const explicitId = parsed.explicitId;
  if (explicitId !== undefined) {
    const id = index.byId.get(fold(explicitId));
    if (id !== undefined)
      candidates.add(id);
  }
  const threshold = opts.minScore ?? index.minScore;
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 5)));
  const normalizedQuery = fold(trimmed);
  const termCount = terms.length;
  const results = [];
  for (const docIndex of candidates) {
    const entry = index.entries[docIndex];
    if (!entry)
      continue;
    let blocked = false;
    for (const term of negatives) {
      if (entry.strengths.has(term)) {
        blocked = true;
        break;
      }
    }
    if (blocked)
      continue;
    const exactId = explicitId !== undefined && fold(entry.doc.id) === fold(explicitId);
    let value = 0;
    let hits = 0;
    let nameHits = 0;
    for (const term of terms) {
      const strength = entry.strengths.get(term);
      if (!strength || strength.score <= 0)
        continue;
      hits += 1;
      value += strength.score;
      if (strength.name)
        nameHits += 1;
    }
    if (hits === 0 && !exactId)
      continue;
    const coverage = termCount > 0 ? hits / termCount : exactId ? 1 : 0;
    value *= Math.pow(coverage, 1.3);
    if (exactId)
      value += 40;
    for (const phrase of parsed.phrases) {
      if (entry.text.includes(phrase))
        value += 4;
    }
    if (normalizedQuery === fold(entry.doc.id))
      value += 30;
    value += Math.min(nameHits, 3) * 0.45;
    if (!exactId && value < threshold)
      continue;
    results.push({ id: entry.doc.id, score: Number(value.toFixed(4)), coverage });
  }
  results.sort((a, b) => b.score - a.score || b.coverage - a.coverage || a.id.localeCompare(b.id));
  return results.slice(0, limit);
}

// src/core/scanner.ts
import fs from "node:fs";
import path3 from "node:path";
import { TextDecoder } from "node:util";

// src/core/frontmatter.ts
var TOP_KEY = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/;
var LIST_ITEM = /^-\s+(.*)$/;
function countIndent(raw, line, issues) {
  let n = 0;
  for (const ch of raw) {
    if (ch === " ")
      n++;
    else if (ch === "\t") {
      n += 2;
      issues.push({ code: "invalid-yaml", message: "tab indentation is not supported", line });
    } else
      break;
  }
  return n;
}
function unquote(raw) {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replaceAll("''", "'");
  }
  return v;
}
function stripInlineComment(raw) {
  const v = raw.trim();
  if (v.startsWith('"') || v.startsWith("'") || v.startsWith("{") || v.startsWith("["))
    return v;
  const idx = v.search(/\s#/);
  return (idx >= 0 ? v.slice(0, idx) : v).trim();
}
function scalar(raw, issues, line) {
  const v = stripInlineComment(raw);
  if (v === "")
    return "";
  if (v === "true")
    return true;
  if (v === "false")
    return false;
  if (v === "null" || v === "~")
    return null;
  if (v.startsWith("{") && v.endsWith("}") || v.startsWith("[") && v.endsWith("]")) {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return unquote(v);
}
function collectBlock(lines, start, parentIndent) {
  let i = start;
  const out = [];
  while (i < lines.length) {
    const l = lines[i];
    if (l.text.trim() === "") {
      out.push("");
      i++;
      continue;
    }
    if (l.indent <= parentIndent)
      break;
    out.push(l.text);
    i++;
  }
  while (out.length && out[out.length - 1] === "")
    out.pop();
  return { lines: out, next: i };
}
function blockScalar(header, rawLines) {
  const style = header.trim()[0];
  const nonEmpty = rawLines.filter((l) => l.trim() !== "");
  const minIndent = nonEmpty.length ? Math.min(...nonEmpty.map((l) => (l.match(/^ */) ?? [""])[0].length)) : 0;
  const stripped = rawLines.map((l) => l.trim() === "" ? "" : l.slice(minIndent));
  if (style === "|")
    return stripped.join(`
`).replace(/\n+$/, "");
  const paragraphs = [];
  let current = [];
  for (const line of stripped) {
    if (line === "") {
      if (current.length) {
        paragraphs.push(current.map((s) => s.trim()).join(" "));
        current = [];
      }
    } else
      current.push(line);
  }
  if (current.length)
    paragraphs.push(current.map((s) => s.trim()).join(" "));
  return paragraphs.join(`
`).replace(/\n+$/, "");
}
function parseMap(lines, start, baseIndent, issues) {
  const obj = Object.create(null);
  let i = start;
  while (i < lines.length) {
    const l = lines[i];
    if (l.text.trim() === "" || l.text.trim().startsWith("#")) {
      i++;
      continue;
    }
    if (l.indent < baseIndent)
      break;
    if (l.indent > baseIndent) {
      issues.push({ code: "unexpected-indent", message: "unexpected indentation", line: l.line });
      i++;
      continue;
    }
    const m = l.text.trim().match(TOP_KEY);
    if (!m) {
      issues.push({ code: "invalid-yaml", message: "expected key: value", line: l.line });
      i++;
      continue;
    }
    const key = m[1];
    const rest = m[2] ?? "";
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      issues.push({ code: "duplicate-key", message: `duplicate key: ${key}`, line: l.line });
      const skipped = collectBlock(lines, i + 1, l.indent);
      i = skipped.next;
      continue;
    }
    if (rest.trim().startsWith(">") || rest.trim().startsWith("|")) {
      const block = collectBlock(lines, i + 1, l.indent);
      obj[key] = blockScalar(rest, block.lines);
      i = block.next;
      continue;
    }
    if (rest.trim() === "") {
      const nextNonBlank = lines.slice(i + 1).find((x) => x.text.trim() !== "" && !x.text.trim().startsWith("#"));
      if (!nextNonBlank) {
        obj[key] = {};
        i++;
        continue;
      }
      const first = nextNonBlank.text.trim();
      if (first.startsWith("- ") && nextNonBlank.indent >= l.indent) {
        const listRes = parseList(lines, i + 1, nextNonBlank.indent, issues);
        obj[key] = listRes.value;
        i = listRes.next;
        continue;
      }
      if (nextNonBlank.indent <= l.indent) {
        obj[key] = {};
        i++;
        continue;
      }
      const child = parseMap(lines, i + 1, nextNonBlank.indent, issues);
      obj[key] = child.value;
      i = child.next;
      continue;
    }
    obj[key] = scalar(rest, issues, l.line);
    i++;
  }
  return { value: obj, next: i };
}
function parseList(lines, start, baseIndent, issues) {
  const arr = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i];
    if (l.text.trim() === "" || l.text.trim().startsWith("#")) {
      i++;
      continue;
    }
    if (l.indent < baseIndent)
      break;
    if (l.indent > baseIndent) {
      issues.push({ code: "unexpected-indent", message: "unexpected indentation in list", line: l.line });
      i++;
      continue;
    }
    const m = l.text.trim().match(LIST_ITEM);
    if (!m)
      break;
    const itemText = (m[1] ?? "").trim();
    const kv = itemText.match(TOP_KEY);
    if (!kv) {
      arr.push(scalar(itemText, issues, l.line));
      i++;
      continue;
    }
    const item = Object.create(null);
    item[kv[1]] = scalar(kv[2] ?? "", issues, l.line);
    i++;
    const childIndent = lines.slice(i).find((x) => x.text.trim() !== "" && !x.text.trim().startsWith("#"))?.indent ?? -1;
    if (childIndent > baseIndent) {
      const child = parseMap(lines, i, childIndent, issues);
      Object.assign(item, child.value);
      i = child.next;
    }
    arr.push(item);
  }
  return { value: arr, next: i };
}
function parseFrontmatter(text, options = {}) {
  const issues = [];
  const maxBytes = options.maxBytes ?? 8192;
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const match = source.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) {
    if (/^---[ \t]*\r?\n/.test(source)) {
      if (Buffer.byteLength(source, "utf8") >= maxBytes) {
        issues.push({
          code: "frontmatter-too-large",
          message: `frontmatter exceeds ${maxBytes} bytes (no closing delimiter within the read limit)`
        });
      } else {
        issues.push({ code: "frontmatter-unterminated", message: "frontmatter has no closing delimiter" });
      }
    } else {
      issues.push({ code: "frontmatter-missing", message: "file does not start with frontmatter" });
    }
    return { data: {}, body: source, issues };
  }
  if (Buffer.byteLength(match[0], "utf8") > maxBytes) {
    issues.push({
      code: "frontmatter-too-large",
      message: `frontmatter exceeds ${maxBytes} bytes`
    });
    return { data: {}, body: source.slice(match[0].length), issues };
  }
  const raw = match[1] ?? "";
  const rawLines = raw.split(/\r?\n/);
  const lines = rawLines.map((t, idx) => ({
    indent: countIndent(t, idx + 2, issues),
    text: t,
    line: idx + 2
  }));
  const parsed = parseMap(lines, 0, 0, issues);
  return { data: parsed.value, body: source.slice(match[0].length), issues };
}

// src/core/security.ts
import { lstatSync, realpathSync, statSync as statSync2 } from "node:fs";
import * as path2 from "node:path";
var RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
var MAX_RELATIVE_PATH_LENGTH = 512;
function reject(reason) {
  return { ok: false, reason };
}
function isPathInside(parent, child) {
  if (typeof parent !== "string" || typeof child !== "string")
    return false;
  if (parent.length === 0 || child.length === 0)
    return false;
  const relative2 = path2.relative(parent, child);
  if (relative2 === "")
    return true;
  if (path2.isAbsolute(relative2))
    return false;
  if (relative2 === "..")
    return false;
  if (relative2.startsWith(`..${path2.sep}`))
    return false;
  if (relative2.startsWith("../"))
    return false;
  return true;
}
function checkRelativePath(rel) {
  if (typeof rel !== "string")
    return reject("not-a-string");
  if (rel.length === 0)
    return reject("empty");
  if (rel.length > MAX_RELATIVE_PATH_LENGTH)
    return reject("too-long");
  if (rel.includes("\x00"))
    return reject("nul-byte");
  if (rel.startsWith("//") || rel.startsWith("\\\\"))
    return reject("unc");
  if (rel.includes("\\"))
    return reject("backslash");
  if (/^[A-Za-z]:/.test(rel))
    return reject("drive-letter");
  if (path2.win32.isAbsolute(rel) || rel.startsWith("/")) {
    return reject("absolute");
  }
  const segments = rel.split("/");
  for (const segment of segments) {
    if (segment.length === 0)
      return reject("empty-segment");
    if (segment === ".")
      return reject("dot-segment");
    if (segment === "..")
      return reject("parent-segment");
    if (segment.includes(":"))
      return reject("ads");
    if (RESERVED_DEVICE_NAME.test(segment)) {
      return reject("reserved-device-name");
    }
  }
  return { ok: true, value: rel };
}
function safeRealpath(p) {
  if (typeof p !== "string" || p.length === 0)
    return null;
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}
function formatStamp(stats) {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}
function lstatStamp(p) {
  try {
    return formatStamp(lstatSync(p, { bigint: true }));
  } catch {
    return null;
  }
}
function normalizeForCompare(p) {
  if (typeof p !== "string")
    return "";
  let normalized = p.replace(/\\/g, "/");
  normalized = normalized.replace(/^([A-Za-z]):/, (_match, drive) => `${drive.toLowerCase()}:`);
  if (process.platform === "win32")
    normalized = normalized.toLowerCase();
  return normalized;
}

// src/core/scanner.ts
var realpathCache = new Map;
var parsedCache = new Map;
var IGNORED = new Set(["node_modules", ".git", ".hg", ".svn", ".cache", "dist", "build", "__pycache__"]);
var USE_WHEN = /(?:use when|use for|适用于|当需要|触发)[:：\s]+([^\n.。]{2,120})/gi;
function normalizeId(dirName) {
  const id = dirName.normalize("NFKC").toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
  return id || dirName.toLowerCase();
}
function cachedRealpath(logical) {
  const key = normalizeForCompare(logical);
  const stamp = lstatStamp(logical);
  if (stamp !== null) {
    const cached = realpathCache.get(key);
    if (cached && cached.stamp === stamp)
      return cached.real;
    if (cached)
      realpathCache.delete(key);
  }
  const real = safeRealpath(logical);
  if (stamp !== null && real !== null) {
    let singleHop = true;
    try {
      if (fs.lstatSync(logical).isSymbolicLink()) {
        const raw = fs.readlinkSync(logical);
        const target = path3.isAbsolute(raw) ? raw : path3.resolve(path3.dirname(logical), raw);
        singleHop = !fs.lstatSync(target).isSymbolicLink() && normalizeForCompare(path3.resolve(target)) === normalizeForCompare(real);
      }
    } catch {
      singleHop = false;
    }
    if (singleHop) {
      realpathCache.set(key, { stamp, real });
    }
  } else if (stamp === null) {
    realpathCache.delete(key);
  }
  return real;
}
function clearScanCaches() {
  realpathCache.clear();
  parsedCache.clear();
}
function parsedKey(root, skillLogical, index, maxFrontmatterBytes) {
  return `${normalizeForCompare(root.path)}\x00${normalizeForCompare(skillLogical)}\x00${index.bodyPrefixChars}:${index.maxPrefixLines}:${index.maxHeadings}:${index.maxTriggerClauses}:${maxFrontmatterBytes}`;
}
function deriveDomain(realBaseDir, allowedReals) {
  for (const targetReal of allowedReals) {
    if (isPathInside(targetReal, realBaseDir)) {
      const rel = path3.relative(targetReal, realBaseDir);
      const first = rel.split(path3.sep)[0];
      if (first)
        return first;
    }
  }
  const name = path3.basename(realBaseDir).toLowerCase();
  for (const prefix of ["nature", "cuda", "scientific", "ppt", "matlab", "drawio", "research"]) {
    if (name.startsWith(`${prefix}-`))
      return prefix;
  }
  return "general";
}
function extractSignals(bodyPrefix, limits) {
  const triggers = [];
  const headings = [];
  const aliases = [];
  const lines = bodyPrefix.split(/\r?\n/).slice(0, limits.maxLines);
  for (const line of lines) {
    const h = line.match(/^#{1,2}\s+(.+)$/);
    if (h) {
      if (headings.length >= limits.maxHeadings)
        continue;
      const text = h[1].trim();
      headings.push(text);
      triggers.push(text);
      continue;
    }
    for (const m of line.matchAll(USE_WHEN)) {
      const text = (m[1] ?? "").trim();
      if (text)
        aliases.push(text);
    }
  }
  const derivedKeywords = [...new Set(headings.flatMap((h) => h.split(/[^A-Za-z0-9_+-]+/)).filter((t) => t.length > 2))].slice(0, 32);
  return {
    triggers: [...new Set(triggers)].slice(0, limits.maxTriggers),
    derivedKeywords,
    derivedAliases: [...new Set(aliases)].slice(0, limits.maxTriggers)
  };
}
function decodeUtf8(buf, allowTruncatedTail) {
  const maxTrim = allowTruncatedTail ? Math.min(3, buf.length) : 0;
  for (let trim = 0;trim <= maxTrim; trim++) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - trim));
    } catch {}
  }
  return null;
}
function readPrefix(file, maxBytes, fileSize) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return decodeUtf8(buf.subarray(0, n), fileSize > n);
  } finally {
    fs.closeSync(fd);
  }
}
function buildRecord(ctx, root, allowedReals, dirLogical, dirReal, skillLogical, skillReal, sizeBytes, skillStamp, realStamp, kind) {
  if (sizeBytes > ctx.config.limits.maxSkillBytes) {
    ctx.diagnostics.push({
      code: "too-large",
      path: skillLogical,
      message: `SKILL.md exceeds ${ctx.config.limits.maxSkillBytes} bytes`
    });
    return null;
  }
  const key = parsedKey(root, skillLogical, ctx.config.index, ctx.config.limits.maxFrontmatterBytes);
  const cached = parsedCache.get(key);
  const validCached = cached && skillStamp !== null && realStamp !== null && cached.skillStamp === skillStamp && cached.realStamp === realStamp && cached.kind === kind ? cached : undefined;
  let parsed;
  if (validCached) {
    ctx.cacheHits += 1;
    parsed = validCached;
  } else {
    ctx.cacheMisses += 1;
    ctx.filesRead += 1;
    let raw;
    try {
      raw = readPrefix(skillReal, Math.min(sizeBytes, ctx.config.limits.maxFrontmatterBytes + ctx.config.index.bodyPrefixChars), sizeBytes);
    } catch (error) {
      parsedCache.delete(key);
      ctx.diagnostics.push({ code: "read-failed", path: skillLogical, message: String(error) });
      return null;
    }
    if (raw === null) {
      parsedCache.delete(key);
      ctx.diagnostics.push({ code: "read-failed", path: skillLogical, message: "invalid UTF-8 in SKILL.md" });
      return null;
    }
    const fm = parseFrontmatter(raw, { maxBytes: ctx.config.limits.maxFrontmatterBytes });
    const recordDiagnostics = [];
    if (fm.issues.length) {
      recordDiagnostics.push({
        code: fm.issues.some((i) => i.code === "frontmatter-too-large") ? "frontmatter-too-large" : "invalid-frontmatter",
        message: fm.issues.map((i) => i.message).join("; ")
      });
    }
    const name = typeof fm.data.name === "string" ? fm.data.name.trim() : "";
    const description = typeof fm.data.description === "string" ? fm.data.description.trim() : "";
    if (!name || !description) {
      ctx.diagnostics.push(...recordDiagnostics.map((d) => ({ ...d, path: skillLogical })));
      ctx.diagnostics.push({
        code: "invalid-frontmatter",
        path: skillLogical,
        message: "name and description are required"
      });
      parsedCache.delete(key);
      return null;
    }
    const metadata = fm.data.metadata;
    const version = metadata && typeof metadata === "object" && typeof metadata.version === "string" ? metadata.version : undefined;
    const signals = extractSignals(fm.body.slice(0, ctx.config.index.bodyPrefixChars), {
      maxLines: ctx.config.index.maxPrefixLines,
      maxHeadings: ctx.config.index.maxHeadings,
      maxTriggers: ctx.config.index.maxTriggerClauses
    });
    parsed = {
      skillStamp: skillStamp ?? "",
      realStamp: realStamp ?? "",
      kind,
      name,
      description,
      ...version ? { version } : {},
      manualOnly: fm.data["disable-model-invocation"] === true,
      sizeBytes,
      triggers: signals.triggers,
      derivedKeywords: signals.derivedKeywords,
      derivedAliases: signals.derivedAliases,
      fileStamp: realStamp ?? String(sizeBytes),
      diagnostics: recordDiagnostics
    };
    if (skillStamp !== null && realStamp !== null)
      parsedCache.set(key, parsed);
  }
  for (const d of parsed.diagnostics) {
    ctx.diagnostics.push({ code: d.code, path: skillLogical, message: d.message });
  }
  const dirName = path3.basename(dirLogical);
  const id = normalizeId(dirName);
  if (ctx.records.has(id)) {
    ctx.conflicts.push(id);
    ctx.diagnostics.push({ code: "duplicate-id", path: skillLogical, message: `duplicate skill id: ${id}` });
    return null;
  }
  const domain = deriveDomain(dirReal, allowedReals);
  return {
    id,
    dirName,
    name: parsed.name,
    description: parsed.description,
    ...parsed.version ? { version: parsed.version } : {},
    root: root.label,
    rootPath: root.path,
    baseDir: dirLogical,
    realBaseDir: dirReal,
    skillPath: skillLogical,
    realSkillPath: skillReal,
    sizeBytes: parsed.sizeBytes,
    domain,
    manualOnly: parsed.manualOnly,
    category: domain === "general" ? undefined : domain,
    keywords: ctx.config.rules[id] ?? [],
    aliases: [],
    tags: [domain],
    triggers: parsed.triggers,
    derivedKeywords: parsed.derivedKeywords,
    derivedAliases: parsed.derivedAliases,
    fileStamp: parsed.fileStamp,
    ...skillReal !== skillLogical ? { linkRealpath: skillReal } : {}
  };
}
function pushBroken(ctx, logical) {
  ctx.broken += 1;
  let target = "";
  try {
    target = fs.readlinkSync(logical);
  } catch {
    target = "";
  }
  ctx.diagnostics.push({
    code: "broken-symlink",
    path: logical,
    ...target ? { target } : {},
    message: "symlink target does not exist"
  });
}
function walk(ctx, root, rootReal, allowedReals, dirLogical, dirReal, depth) {
  if (ctx.maxSkillsReached)
    return;
  if (depth > ctx.config.limits.maxDepth) {
    ctx.diagnostics.push({
      code: "too-deep",
      path: dirLogical,
      message: `directory depth ${depth} exceeds maxDepth ${ctx.config.limits.maxDepth}`
    });
    return;
  }
  const seenKey = normalizeForCompare(dirReal);
  if (ctx.seenRealDirs.has(seenKey))
    return;
  ctx.seenRealDirs.add(seenKey);
  let entries;
  try {
    entries = fs.readdirSync(dirLogical, { withFileTypes: true });
  } catch (error) {
    ctx.diagnostics.push({ code: "read-failed", path: dirLogical, message: String(error) });
    return;
  }
  if (depth === 0) {
    ctx.entries += entries.filter((d) => !d.name.startsWith(".")).length;
  }
  for (const de of entries) {
    if (de.name.startsWith(".") || IGNORED.has(de.name))
      continue;
    if (!de.isDirectory() && !de.isSymbolicLink())
      continue;
    const safeName = checkRelativePath(de.name);
    const logical = path3.join(dirLogical, de.name);
    if (!safeName.ok) {
      ctx.diagnostics.push({
        code: "read-failed",
        path: logical,
        message: `unsafe path segment: ${safeName.reason}`
      });
      continue;
    }
    let real = path3.join(dirReal, de.name);
    if (de.isSymbolicLink()) {
      if (depth === 0)
        ctx.symlinks += 1;
      const resolved = cachedRealpath(logical);
      if (depth === 0 && !resolved) {
        pushBroken(ctx, logical);
      }
      if (!root.followSymlinks || !resolved)
        continue;
      real = resolved;
      if (!isPathInside(rootReal, real) && !allowedReals.some((target) => isPathInside(target, real))) {
        ctx.diagnostics.push({ code: "symlink-outside", path: logical, target: real, message: "symlink target is outside the whitelist" });
        continue;
      }
    }
    const skillLogical = path3.join(logical, "SKILL.md");
    const skillReal = path3.join(real, "SKILL.md");
    const skillStamp = lstatStamp(skillLogical);
    if (skillStamp === null) {
      if (de.isSymbolicLink()) {
        try {
          if (!fs.statSync(real).isDirectory())
            continue;
        } catch {
          if (depth === 0)
            pushBroken(ctx, logical);
          continue;
        }
      }
      walk(ctx, root, rootReal, allowedReals, logical, real, depth + 1);
      continue;
    }
    const cachedEntry = parsedCache.get(parsedKey(root, skillLogical, ctx.config.index, ctx.config.limits.maxFrontmatterBytes));
    if (cachedEntry && cachedEntry.kind === "file" && cachedEntry.skillStamp === skillStamp && cachedEntry.realStamp === skillStamp) {
      const record = buildRecord(ctx, root, allowedReals, logical, real, skillLogical, skillReal, cachedEntry.sizeBytes, skillStamp, skillStamp, "file");
      if (record) {
        if (ctx.records.size >= ctx.config.limits.maxSkills) {
          ctx.maxSkillsReached = true;
          ctx.diagnostics.push({
            code: "read-failed",
            path: skillLogical,
            message: `maxSkills exceeded (${ctx.config.limits.maxSkills})`
          });
          return;
        }
        ctx.records.set(record.id, record);
      }
      continue;
    }
    let st;
    let realStamp;
    let finalSkillReal = skillReal;
    let kind = "file";
    try {
      const lstat = fs.lstatSync(skillLogical);
      if (lstat.isSymbolicLink()) {
        if (!root.followSymlinks)
          continue;
        kind = "symlink";
        const resolved = cachedRealpath(skillLogical);
        if (!resolved) {
          ctx.diagnostics.push({
            code: "broken-symlink",
            path: skillLogical,
            message: "SKILL.md symlink target does not exist"
          });
          continue;
        }
        if (!isPathInside(real, resolved)) {
          ctx.diagnostics.push({ code: "symlink-outside", path: skillLogical, target: resolved, message: "SKILL.md symlink escapes the skill directory" });
          continue;
        }
        finalSkillReal = resolved;
        const finalStat = fs.statSync(finalSkillReal);
        if (!finalStat.isFile())
          continue;
        st = finalStat;
        realStamp = lstatStamp(finalSkillReal);
      } else {
        if (!lstat.isFile())
          throw new Error("not a file");
        st = lstat;
        realStamp = skillStamp;
      }
    } catch {
      walk(ctx, root, rootReal, allowedReals, logical, real, depth + 1);
      continue;
    }
    const record = buildRecord(ctx, root, allowedReals, logical, real, skillLogical, finalSkillReal, st.size, skillStamp, realStamp, kind);
    if (record) {
      if (ctx.records.size >= ctx.config.limits.maxSkills) {
        ctx.maxSkillsReached = true;
        ctx.diagnostics.push({
          code: "read-failed",
          path: skillLogical,
          message: `maxSkills exceeded (${ctx.config.limits.maxSkills})`
        });
        return;
      }
      ctx.records.set(record.id, record);
    }
  }
}
function scanConfig(config) {
  const ctx = {
    config,
    diagnostics: [],
    records: new Map,
    conflicts: [],
    seenRealDirs: new Set,
    cacheHits: 0,
    cacheMisses: 0,
    filesRead: 0,
    maxSkillsReached: false,
    entries: 0,
    symlinks: 0,
    broken: 0
  };
  for (const root of config.roots) {
    if (ctx.maxSkillsReached)
      break;
    const rootReal = safeRealpath(root.path);
    if (!rootReal) {
      ctx.diagnostics.push({ code: "read-failed", path: root.path, message: "root does not exist" });
      continue;
    }
    const allowedReals = root.allowedSymlinkTargets.map((target) => safeRealpath(target)).filter((target) => Boolean(target));
    walk(ctx, root, rootReal, allowedReals, root.path, rootReal, 0);
  }
  return {
    records: [...ctx.records.values()],
    diagnostics: ctx.diagnostics,
    entries: ctx.entries,
    symlinks: ctx.symlinks,
    broken: ctx.broken,
    cacheHits: ctx.cacheHits,
    cacheMisses: ctx.cacheMisses,
    filesRead: ctx.filesRead
  };
}

// src/core/catalog.ts
class CatalogError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "CatalogError";
  }
}
function clamp(n, min, max) {
  if (!Number.isFinite(n))
    return min;
  return Math.max(min, Math.min(max, n));
}
function greeting(text) {
  const t = text.trim().toLowerCase();
  if (t.length < 2)
    return true;
  if (t.startsWith("/"))
    return true;
  return /^(继续|好的|好|ok|okay|yes|no|嗯|谢谢|thanks|thank you|hi|hello|在吗)[\s!！。,.，]*$/.test(t);
}
function shouldEarlyExit(text, minChars) {
  const t = text.trim();
  if (t.length < Math.max(1, minChars))
    return true;
  if (t.startsWith("/"))
    return true;
  return greeting(t);
}
function toRankDoc(r) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    keywords: r.keywords,
    triggers: r.triggers,
    aliases: r.aliases,
    tags: r.tags,
    derivedKeywords: r.derivedKeywords,
    derivedAliases: r.derivedAliases
  };
}
function fitBudget(response, budget) {
  let results = response.results;
  const build = () => ({
    ...response,
    returned: results.length,
    results
  });
  while (results.length > 0 && JSON.stringify(build()).length > budget) {
    let longest = results[0];
    for (const hit of results) {
      if (hit.summary.length > longest.summary.length)
        longest = hit;
    }
    if (longest.summary.length === 0) {
      results = results.slice(0, -1);
      continue;
    }
    const nextLength = Math.max(0, longest.summary.length - 32);
    results = results.map((hit) => hit === longest ? { ...hit, summary: hit.summary.slice(0, nextLength) } : hit);
  }
  return build();
}
function suggestIds(id, records) {
  const needle = id.trim().toLowerCase();
  if (!needle)
    return [];
  const scored = [...records.keys()].map((key) => {
    let prefix = 0;
    while (prefix < key.length && prefix < needle.length && key[prefix] === needle[prefix])
      prefix++;
    const score = (key.includes(needle) ? 20 : 0) + (needle.includes(key) ? 10 : 0) + prefix * 2 - Math.abs(key.length - needle.length) * 0.1;
    return { key, score };
  });
  return scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, 3).map((item) => item.key);
}

class Catalog {
  config;
  matcher;
  records = new Map;
  searchable = [];
  excluded = new Set;
  rootPolicy = new Map;
  index = null;
  diagnostics = [];
  conflicts = [];
  entries = 0;
  symlinks = 0;
  broken = 0;
  indexMs = 0;
  refreshedAt = 0;
  inflight = null;
  scans = 0;
  indexBuilds = 0;
  indexFingerprint = "";
  constructor(config) {
    this.config = config;
    this.matcher = createConceptMatcher([...defaultConceptGroups(), ...config.aliases]);
  }
  get scanCount() {
    return this.scans;
  }
  get indexBuildCount() {
    return this.indexBuilds;
  }
  async ensureFresh(force = false) {
    const fresh = this.index !== null && Date.now() - this.refreshedAt < this.config.limits.refreshTtlMs;
    if (fresh && !force)
      return;
    if (this.inflight)
      return this.inflight;
    this.inflight = Promise.resolve().then(() => this.doRefresh());
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }
  async refreshOnce() {
    clearScanCaches();
    await this.ensureFresh(true);
  }
  doRefresh() {
    const started = Date.now();
    const scan = scanConfig(this.config);
    const exclude = new Set(this.config.exclude.map((id) => id.toLowerCase()));
    this.records = new Map(scan.records.map((r) => [r.id, r]));
    this.excluded = new Set(scan.records.filter((r) => exclude.has(r.id.toLowerCase())).map((r) => r.id));
    this.searchable = scan.records.filter((r) => !this.excluded.has(r.id));
    this.diagnostics = scan.diagnostics;
    this.conflicts = [...new Set(scan.diagnostics.filter((d) => d.code === "duplicate-id").map((d) => d.message.replace(/^duplicate skill id:\s*/, "")))];
    this.entries = scan.entries;
    this.symlinks = scan.symlinks;
    this.broken = scan.broken;
    this.rootPolicy.clear();
    for (const root of this.config.roots) {
      const rootReal = safeRealpath(root.path);
      if (!rootReal)
        continue;
      this.rootPolicy.set(normalizeForCompare(root.path), {
        rootReal,
        allowedReals: root.allowedSymlinkTargets.map((target) => safeRealpath(target)).filter((target) => Boolean(target))
      });
    }
    const fingerprint = `${this.searchable.map((r) => `${r.id}\x00${r.fileStamp}\x00${r.domain}\x00${normalizeForCompare(r.realBaseDir)}`).sort().join("\x01")}\x02${[...this.excluded].sort().join("\x01")}`;
    if (this.index === null || fingerprint !== this.indexFingerprint) {
      this.index = createSearchIndex(this.searchable.map(toRankDoc), {
        maxDescriptionChars: this.config.index.maxDescriptionChars,
        matcher: this.matcher
      });
      this.indexFingerprint = fingerprint;
      this.indexBuilds++;
    }
    this.indexMs = Date.now() - started;
    this.refreshedAt = Date.now();
    this.scans++;
  }
  toHit(id, score, summaryChars = this.config.search.maxSummaryChars) {
    const rec = this.records.get(id);
    if (!rec)
      return null;
    return {
      id: rec.id,
      name: rec.name,
      summary: summarize(rec.description, summaryChars),
      path: rec.skillPath,
      ...rec.realSkillPath !== rec.skillPath ? { realPath: rec.realSkillPath } : {},
      domain: rec.domain,
      sizeBytes: rec.sizeBytes,
      score,
      ...rec.manualOnly ? { manualOnly: true } : {}
    };
  }
  verifyRecord(rec) {
    const policy = this.rootPolicy.get(normalizeForCompare(rec.rootPath));
    if (!policy)
      return false;
    const real = safeRealpath(rec.skillPath);
    if (!real)
      return false;
    if (!isPathInside(policy.rootReal, real) && !policy.allowedReals.some((target) => isPathInside(target, real))) {
      return false;
    }
    if (normalizeForCompare(real) !== normalizeForCompare(rec.realSkillPath))
      return false;
    const stamp = lstatStamp(real);
    return stamp !== null && (stamp === rec.fileStamp || rec.fileStamp === String(rec.sizeBytes));
  }
  findRecord(id) {
    const key = id.trim().toLowerCase();
    return this.records.get(key) ?? [...this.records.values()].find((r) => r.dirName.toLowerCase() === key || r.name.toLowerCase() === key);
  }
  async search(query, opts = {}) {
    if (typeof query !== "string")
      throw new CatalogError("INVALID_QUERY", "query must be a string");
    if ([...query].length > 4000)
      throw new CatalogError("INVALID_QUERY", "query exceeds 4000 characters");
    await this.ensureFresh();
    const limit = clamp(opts.limit ?? this.config.search.defaultLimit, 1, this.config.search.maxLimit);
    const q = query.trim();
    if (q === "" || q === "*") {
      const counts = new Map;
      for (const rec of this.searchable) {
        if (opts.root && rec.root !== opts.root)
          continue;
        const entry = counts.get(rec.domain) ?? { count: 0, sampleIds: [] };
        entry.count++;
        if (entry.sampleIds.length < 3)
          entry.sampleIds.push(rec.id);
        counts.set(rec.domain, entry);
      }
      const domains = [...counts.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 15).map(([name, v]) => ({ name, count: v.count, sampleIds: v.sampleIds }));
      const total = opts.root ? this.searchable.filter((r) => r.root === opts.root).length : this.searchable.length;
      return { totalIndexed: total, returned: 0, results: [], domains };
    }
    let searchable = opts.root ? this.searchable.filter((r) => r.root === opts.root) : this.searchable;
    const buildIndex = () => opts.root ? createSearchIndex(searchable.map(toRankDoc), {
      maxDescriptionChars: this.config.index.maxDescriptionChars,
      matcher: this.matcher
    }) : this.index;
    let index = buildIndex();
    if (!index)
      return { totalIndexed: searchable.length, returned: 0, results: [] };
    const explicitId = parseQuery(q).explicitId;
    if (explicitId !== undefined) {
      const rec = this.findRecord(explicitId);
      if (rec && (!opts.root || rec.root === opts.root)) {
        const score = q.replace(/^@/, "").toLowerCase() === rec.id ? 70 : 40;
        let hit = this.toHit(rec.id, score);
        if (hit && !this.verifyRecord(rec)) {
          await this.refreshOnce();
          const fresh = this.findRecord(explicitId);
          hit = fresh && (!opts.root || fresh.root === opts.root) && this.verifyRecord(fresh) ? this.toHit(fresh.id, score) : null;
        }
        const total = opts.root ? this.searchable.filter((r) => r.root === opts.root).length : this.searchable.length;
        return fitBudget({
          totalIndexed: total,
          returned: hit ? 1 : 0,
          results: hit ? [hit] : []
        }, limit <= 5 ? 2000 : 4000);
      }
    }
    const rank = () => {
      if (!index)
        return [];
      const ranked = searchIndex(index, q, { limit, minScore: this.config.search.minScore });
      return ranked.map((r) => this.toHit(r.id, r.score)).filter((h) => h !== null);
    };
    let hits = rank();
    const verified = hits.filter((hit) => {
      const rec = this.records.get(hit.id);
      return rec ? this.verifyRecord(rec) : false;
    });
    if (verified.length !== hits.length) {
      await this.refreshOnce();
      searchable = opts.root ? this.searchable.filter((r) => r.root === opts.root) : this.searchable;
      index = buildIndex();
      if (!index)
        return { totalIndexed: searchable.length, returned: 0, results: [] };
      hits = rank();
    }
    const results = hits.filter((hit) => {
      const rec = this.records.get(hit.id);
      return rec ? this.verifyRecord(rec) : false;
    });
    return fitBudget({ totalIndexed: searchable.length, returned: results.length, results }, limit <= 5 ? 2000 : 4000);
  }
  async locate(id) {
    if (typeof id !== "string")
      throw new CatalogError("INVALID_ID", "id must be a string");
    if (id.trim().length === 0)
      throw new CatalogError("INVALID_ID", "id must not be empty");
    if (id.length > 200)
      throw new CatalogError("INVALID_ID", "id exceeds 200 characters");
    await this.ensureFresh();
    let rec = this.findRecord(id);
    if (rec && !this.verifyRecord(rec)) {
      await this.refreshOnce();
      rec = this.findRecord(id);
    }
    if (!rec || !this.verifyRecord(rec)) {
      const suggestions = suggestIds(id, this.records);
      const suffix = suggestions.length ? `; did you mean ${suggestions.join(", ")}?` : "";
      throw new CatalogError("SKILL_NOT_FOUND", `skill not found: ${id}${suffix}`);
    }
    const topLevelDirs = this.topLevelDirs(rec);
    return {
      id: rec.id,
      name: rec.name,
      ...rec.version ? { version: rec.version } : {},
      description: summarize(rec.description, this.config.index.locateDescriptionChars),
      path: rec.skillPath,
      baseDir: rec.baseDir,
      ...rec.realSkillPath !== rec.skillPath ? { realPath: rec.realSkillPath } : {},
      ...rec.realBaseDir !== rec.baseDir ? { realBaseDir: rec.realBaseDir } : {},
      sizeBytes: rec.sizeBytes,
      topLevelDirs,
      domain: rec.domain,
      ...rec.manualOnly ? { manualOnly: true } : {},
      root: rec.root
    };
  }
  topLevelDirs(rec) {
    const out = [];
    try {
      for (const de of fs2.readdirSync(rec.baseDir, { withFileTypes: true })) {
        if (de.name.startsWith("."))
          continue;
        if (!de.isDirectory() && !de.isSymbolicLink())
          continue;
        if (!checkRelativePath(de.name).ok)
          continue;
        const logical = path4.join(rec.baseDir, de.name);
        if (de.isSymbolicLink()) {
          const real = safeRealpath(logical);
          if (!real || !isPathInside(rec.realBaseDir, real))
            continue;
          try {
            if (!fs2.statSync(real).isDirectory())
              continue;
          } catch {
            continue;
          }
        }
        out.push(de.name);
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => a.localeCompare(b)).slice(0, 24);
  }
  async hint(text, opts = {}) {
    if (!this.config.hint.enabled)
      return [];
    if (typeof text !== "string")
      return [];
    if ([...text].length > 8000)
      throw new CatalogError("INVALID_QUERY", "hint text exceeds 8000 characters");
    if (this.config.hint.earlyExit && shouldEarlyExit(text, this.config.hint.minQueryChars))
      return [];
    const terms = tokenize(text, { maxTokens: 16 });
    if (terms.length < this.config.hint.minQueryTerms)
      return [];
    await this.ensureFresh();
    const limit = clamp(opts.limit ?? this.config.hint.limit, 1, 2);
    const build = () => {
      const ranked = searchIndex(this.index, text, {
        limit: Math.max(limit * 32, 64),
        minScore: this.config.hint.minScore
      });
      const hits = [];
      let stale = false;
      for (const r of ranked) {
        if (r.coverage < this.config.hint.minCoverage)
          continue;
        const rec = this.records.get(r.id);
        if (!rec || rec.manualOnly || this.excluded.has(rec.id))
          continue;
        if (!this.verifyRecord(rec)) {
          stale = true;
          continue;
        }
        const hit = this.toHit(rec.id, r.score, this.config.hint.maxSummaryChars);
        if (!hit)
          continue;
        hits.push({ ...hit, coverage: r.coverage });
        if (hits.length >= limit)
          break;
      }
      return { hits, stale };
    };
    let result = build();
    if (result.stale) {
      await this.refreshOnce();
      result = build();
    }
    return result.hits.filter((hit) => {
      const rec = this.records.get(hit.id);
      return rec ? this.verifyRecord(rec) : false;
    });
  }
  async status() {
    await this.ensureFresh();
    return {
      entries: this.entries,
      scanned: this.records.size,
      indexed: this.searchable.length,
      excluded: this.records.size - this.searchable.length,
      symlinks: this.symlinks,
      broken: this.broken,
      conflicts: this.conflicts,
      diagnostics: this.diagnostics,
      indexMs: this.indexMs
    };
  }
  async refresh(force = false) {
    await this.ensureFresh(force);
    return { indexed: this.searchable.length, diagnostics: this.diagnostics };
  }
}

// src/toolset.ts
var MAX_QUERY_CHARS = 4000;
var MAX_ID_CHARS = 200;
var LIMIT_MIN = 1;
var LIMIT_MAX = 15;
var HINT_PREFIX = "[skill-router]";
var TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};
var SEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string" },
    limit: { type: "integer", minimum: LIMIT_MIN, maximum: LIMIT_MAX },
    root: { type: "string" }
  },
  required: ["query"],
  additionalProperties: false
};
var LOCATE_INPUT_SCHEMA = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false
};
var SEARCH_TOOL = {
  name: "search_skills",
  description: "Search local skills when a task may need a specialized skill not already in context. Returns id, summary, path, domain, and size; read it natively. For a known id, use locate_skill. If a loaded SKILL.md names another skill, strip `namespace:`/leading `/`/`@`, then use locate_skill or search_skills.",
  inputSchema: SEARCH_INPUT_SCHEMA,
  annotations: TOOL_ANNOTATIONS
};
var LOCATE_TOOL = {
  name: "locate_skill",
  description: "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
  inputSchema: LOCATE_INPUT_SCHEMA,
  annotations: TOOL_ANNOTATIONS
};
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function rejectUnknown(input, allowed, code) {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key))
      throw new CatalogError(code, `unknown field: ${key}`);
  }
}
function parseSearchInput(input) {
  if (!isPlainObject(input))
    throw new CatalogError("INVALID_QUERY", "query must be a string");
  rejectUnknown(input, Object.keys(SEARCH_INPUT_SCHEMA.properties), "INVALID_QUERY");
  const query = input.query;
  if (typeof query !== "string")
    throw new CatalogError("INVALID_QUERY", "query must be a string");
  if (query.length > 0 && query.trim() === "") {
    throw new CatalogError("INVALID_QUERY", "query must not be blank");
  }
  if ([...query].length > MAX_QUERY_CHARS) {
    throw new CatalogError("INVALID_QUERY", `query exceeds ${MAX_QUERY_CHARS} characters`);
  }
  let limit;
  if (Object.hasOwn(input, "limit")) {
    const value = input.limit;
    if (typeof value !== "number" || !Number.isInteger(value) || value < LIMIT_MIN || value > LIMIT_MAX) {
      throw new CatalogError("INVALID_QUERY", `limit must be an integer between ${LIMIT_MIN} and ${LIMIT_MAX}`);
    }
    limit = value;
  }
  let root;
  if (Object.hasOwn(input, "root")) {
    const value = input.root;
    if (typeof value !== "string")
      throw new CatalogError("INVALID_QUERY", "root must be a string");
    root = value;
  }
  return {
    query,
    ...limit !== undefined ? { limit } : {},
    ...root !== undefined ? { root } : {}
  };
}
function parseLocateInput(input) {
  if (!isPlainObject(input))
    throw new CatalogError("INVALID_ID", "id must be a string");
  rejectUnknown(input, Object.keys(LOCATE_INPUT_SCHEMA.properties), "INVALID_ID");
  const id = input.id;
  if (typeof id !== "string")
    throw new CatalogError("INVALID_ID", "id must be a string");
  if (id.trim() === "")
    throw new CatalogError("INVALID_ID", "id must not be empty");
  if ([...id].length > MAX_ID_CHARS) {
    throw new CatalogError("INVALID_ID", `id exceeds ${MAX_ID_CHARS} characters`);
  }
  return { id };
}
async function executeSearch(catalog, input) {
  const parsed = parseSearchInput(input);
  const options = {};
  if (parsed.limit !== undefined)
    options.limit = parsed.limit;
  if (parsed.root !== undefined)
    options.root = parsed.root;
  return catalog.search(parsed.query, options);
}
async function executeLocate(catalog, input) {
  const parsed = parseLocateInput(input);
  return catalog.locate(parsed.id);
}
function formatHintLine(hits) {
  return hits.map((hit) => `${HINT_PREFIX} ${hit.id} may apply — ${hit.summary} — ${hit.path}`).join(`
`);
}

// src/hosts/opencode.ts
function configPath() {
  return process.env.SKILL_ROUTER_CONFIG?.trim() || fileURLToPath(new URL("./config.jsonc", import.meta.url));
}
function loadSkillText() {
  return readFileSync2(fileURLToPath(new URL("./skills/skill-router/SKILL.md", import.meta.url)), "utf8");
}
function skillDescription(content) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (!frontmatter)
    return;
  const line = frontmatter.split(/\r?\n/).find((entry) => entry.startsWith("description:"));
  const value = line?.slice("description:".length).trim();
  return value ? value : undefined;
}
var opencode_default = {
  id: "skill-router",
  async setup(ctx) {
    const catalog = new Catalog(loadConfig(configPath()));
    const skillText = loadSkillText();
    const description = skillDescription(skillText);
    await ctx.tool.transform((editor) => {
      editor.add({
        name: SEARCH_TOOL.name,
        description: SEARCH_TOOL.description,
        input: SEARCH_TOOL.inputSchema,
        options: { codemode: false },
        async execute(input) {
          return { content: JSON.stringify(await executeSearch(catalog, input)) };
        }
      });
      editor.add({
        name: LOCATE_TOOL.name,
        description: LOCATE_TOOL.description,
        input: LOCATE_TOOL.inputSchema,
        options: { codemode: false },
        async execute(input) {
          return { content: JSON.stringify(await executeLocate(catalog, input)) };
        }
      });
    });
    await ctx.skill.transform((editor) => {
      editor.add({
        id: "skill-router",
        name: "skill-router",
        ...description ? { description } : {},
        autoinvoke: true,
        path: "skill://skill-router/SKILL.md",
        content: skillText
      });
    });
    await ctx.session.hook("prompt", async (event) => {
      try {
        if (process.env.SKILL_ROUTER_HINT === "0")
          return;
        const text = event.prompt.text;
        if (typeof text !== "string" || text.length === 0)
          return;
        if (text.startsWith("/"))
          return;
        if (text.includes(HINT_PREFIX))
          return;
        const hits = await catalog.hint(text);
        if (hits.length === 0)
          return;
        event.prompt.text = `${text}

${formatHintLine(hits)}`;
      } catch {}
    });
  }
};
export {
  opencode_default as default
};
