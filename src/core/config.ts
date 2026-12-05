import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  Config,
  HintConfig,
  IndexConfig,
  LimitsConfig,
  RootConfig,
  SearchConfig,
} from "./types.ts";

/**
 * Configuration failures surfaced to the MCP/CLI layers as `CONFIG_ERROR`.
 */
export class ConfigError extends Error {
  readonly code = "CONFIG_ERROR" as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigError";
  }
}

const DEFAULT_CONFIG_RELATIVE = path.join(".config", "skill-router", "config.jsonc");

function defaultConfigPath(): string {
  return path.join(os.homedir(), DEFAULT_CONFIG_RELATIVE);
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

/** Expands `~` and resolves a possibly relative path against `base`. */
function resolveFrom(input: string, base: string): string {
  const expanded = expandHome(input);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// JSONC parsing
// ---------------------------------------------------------------------------

/**
 * Parses JSON with comments (line and block comments) and trailing commas.
 * Both stripping passes are string-aware, so comment markers and commas inside
 * string literals are left untouched.
 */
export function parseJsonc(text: string): unknown {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const withoutComments = stripComments(source);
  const withoutTrailingCommas = stripTrailingCommas(withoutComments);
  try {
    return JSON.parse(withoutTrailingCommas) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid JSONC: ${detail}`, { cause: err });
  }
}

function stripComments(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;

    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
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
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        throw new ConfigError("Invalid JSONC: unterminated block comment");
      }
      // Replace with whitespace so tokens on either side cannot merge.
      out += " ";
      i = end + 2;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function stripTrailingCommas(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;

    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < source.length && isJsonWhitespace(source[j]!)) j++;
      if (source[j] === "}" || source[j] === "]") continue;
    }

    out += ch;
  }

  return out;
}

function isJsonWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

// ---------------------------------------------------------------------------
// Config path resolution
// ---------------------------------------------------------------------------

/** `<PLUGIN_DATA>/config.jsonc`, or `null` when the host did not set PLUGIN_DATA. */
function pluginDataConfigPath(env: NodeJS.ProcessEnv): string | null {
  const data = env.PLUGIN_DATA?.trim();
  if (!data) return null;
  return path.join(resolveFrom(data, process.cwd()), "config.jsonc");
}

/**
 * Resolves the configuration file to use, in priority order:
 * `explicitPath` > `SKILL_ROUTER_CONFIG` > (when `PLUGIN_DATA` is set)
 * `<PLUGIN_DATA>/config.jsonc` > `~/.config/skill-router/config.jsonc`.
 *
 * `PLUGIN_DATA` is authoritative for plugin hosts: when it is set, a missing
 * `<PLUGIN_DATA>/config.jsonc` returns `null` instead of falling through to the
 * home default. Returns `null` when the selected file does not exist.
 */
export function resolveConfigPath(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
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

/**
 * First-run seed for plugin hosts: copies `templatePath` to
 * `<PLUGIN_DATA>/config.jsonc` when that file does not exist yet. The bundled
 * package config is only a template; the live file is owned by the host data
 * directory. Returns the live path, or `null` when no seeding happened.
 */
export function seedPluginDataConfig(
  env: NodeJS.ProcessEnv = process.env,
  templatePath?: string,
): string | null {
  const target = pluginDataConfigPath(env);
  if (!target) return null;
  if (isFile(target)) return target;
  if (!templatePath || !isFile(templatePath)) return null;

  let template: string;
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
    // Another process seeded the file between the check and the write.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return target;
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot seed config file ${target}: ${detail}`, { cause: err });
  }
  return target;
}

function missingConfigMessage(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv,
  templatePath?: string,
): string {
  const candidates: string[] = [];
  const explicit = explicitPath?.trim();
  if (explicit) candidates.push(`- ${resolveFrom(explicit, process.cwd())} (explicit)`);
  const fromEnv = env.SKILL_ROUTER_CONFIG?.trim();
  if (fromEnv) candidates.push(`- ${resolveFrom(fromEnv, process.cwd())} (SKILL_ROUTER_CONFIG)`);
  const pluginDataConfig = pluginDataConfigPath(env);
  if (pluginDataConfig) candidates.push(`- ${pluginDataConfig} (PLUGIN_DATA)`);
  else candidates.push(`- ${defaultConfigPath()} (default)`);
  const lines = [
    `Config file not found. Searched:`,
    ...candidates,
    `Pass --config <path> or set SKILL_ROUTER_CONFIG.`,
  ];
  if (templatePath && !explicit && !fromEnv && isFile(templatePath)) {
    lines.push(`Seed template: ${templatePath}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export function loadConfig(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  templatePath?: string,
): Config {
  if (!explicitPath?.trim() && !env.SKILL_ROUTER_CONFIG?.trim()) {
    seedPluginDataConfig(env, templatePath);
  }
  const configPath = resolveConfigPath(explicitPath, env);
  if (!configPath) {
    throw new ConfigError(missingConfigMessage(explicitPath, env, templatePath));
  }

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot read config file ${configPath}: ${detail}`, { cause: err });
  }

  let parsed: unknown;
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
    configPath,
  };
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalObject(value: unknown, where: string): Record<string, unknown> {
  return value === undefined ? {} : asObject(value, where);
}

interface NumberOptions {
  min: number;
  max: number;
  integer?: boolean;
}

function readNumber(
  source: Record<string, unknown>,
  key: string,
  where: string,
  fallback: number,
  options: NumberOptions,
): number {
  const value = source[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${where}.${key} must be a finite number`);
  }
  let n = options.integer ? Math.trunc(value) : value;
  if (n < options.min) n = options.min;
  if (n > options.max) n = options.max;
  return n;
}

function readBoolean(
  source: Record<string, unknown>,
  key: string,
  where: string,
  fallback: boolean,
): boolean {
  const value = source[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new ConfigError(`${where}.${key} must be a boolean`);
  }
  return value;
}

function parseStringArray(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where} must be an array of strings`);
  }
  const out: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string") {
      throw new ConfigError(`${where}[${index}] must be a string`);
    }
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Section parsers
// ---------------------------------------------------------------------------

function parseRoots(value: unknown, configDir: string): RootConfig[] {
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

    let label: string;
    if (obj.label === undefined) {
      label = path.basename(rootPath) || rootPath;
    } else {
      if (typeof obj.label !== "string" || obj.label.trim() === "") {
        throw new ConfigError(`${where}.label must be a non-empty string`);
      }
      label = obj.label.trim();
    }

    const followSymlinks =
      obj.followSymlinks === undefined
        ? true
        : readBoolean(obj, "followSymlinks", where, true);

    const allowedSymlinkTargets = parseStringArray(
      obj.allowedSymlinkTargets,
      `${where}.allowedSymlinkTargets`,
    ).map((target) => resolveFrom(target, configDir));

    return { path: rootPath, label, followSymlinks, allowedSymlinkTargets };
  });
  const labels = new Set<string>();
  for (const root of roots) {
    if (labels.has(root.label)) {
      throw new ConfigError(`config.roots labels must be unique (duplicate: ${root.label})`);
    }
    labels.add(root.label);
  }
  return roots;
}

function parseSearch(value: unknown): SearchConfig {
  const source = optionalObject(value, "config.search");
  const maxLimit = readNumber(source, "maxLimit", "config.search", 15, {
    min: 1,
    max: 15,
    integer: true,
  });
  return {
    defaultLimit: readNumber(source, "defaultLimit", "config.search", 5, {
      min: 1,
      max: maxLimit,
      integer: true,
    }),
    maxLimit,
    maxSummaryChars: readNumber(source, "maxSummaryChars", "config.search", 240, {
      min: 1,
      max: 100_000,
      integer: true,
    }),
    minScore: readNumber(source, "minScore", "config.search", 1.5, {
      min: 0,
      max: 1_000_000_000,
    }),
  };
}

function parseIndex(value: unknown): IndexConfig {
  const source = optionalObject(value, "config.index");
  return {
    bodyPrefixChars: readNumber(source, "bodyPrefixChars", "config.index", 2048, {
      min: 0,
      max: 1_048_576,
      integer: true,
    }),
    maxPrefixLines: readNumber(source, "maxPrefixLines", "config.index", 40, {
      min: 0,
      max: 100_000,
      integer: true,
    }),
    maxHeadings: readNumber(source, "maxHeadings", "config.index", 6, {
      min: 0,
      max: 1_000,
      integer: true,
    }),
    maxTriggerClauses: readNumber(source, "maxTriggerClauses", "config.index", 12, {
      min: 0,
      max: 10_000,
      integer: true,
    }),
    maxDescriptionChars: readNumber(source, "maxDescriptionChars", "config.index", 2400, {
      min: 0,
      max: 1_000_000,
      integer: true,
    }),
    locateDescriptionChars: readNumber(
      source,
      "locateDescriptionChars",
      "config.index",
      2400,
      { min: 0, max: 1_000_000, integer: true },
    ),
  };
}

function parseLimits(value: unknown): LimitsConfig {
  const source = optionalObject(value, "config.limits");
  return {
    maxDepth: readNumber(source, "maxDepth", "config.limits", 4, {
      min: 1,
      max: 64,
      integer: true,
    }),
    maxSkills: readNumber(source, "maxSkills", "config.limits", 2000, {
      min: 1,
      max: 1_000_000,
      integer: true,
    }),
    maxSkillBytes: readNumber(source, "maxSkillBytes", "config.limits", 131072, {
      min: 1,
      max: 1_073_741_824,
      integer: true,
    }),
    maxFrontmatterBytes: readNumber(source, "maxFrontmatterBytes", "config.limits", 8192, {
      min: 1,
      max: 1_073_741_824,
      integer: true,
    }),
    refreshTtlMs: readNumber(source, "refreshTtlMs", "config.limits", 30000, {
      min: 0,
      max: 31_536_000_000,
      integer: true,
    }),
  };
}

function parseHint(value: unknown): HintConfig {
  const source = optionalObject(value, "config.hint");
  return {
    enabled: readBoolean(source, "enabled", "config.hint", true),
    limit: readNumber(source, "limit", "config.hint", 2, {
      min: 1,
      max: 15,
      integer: true,
    }),
    minScore: readNumber(source, "minScore", "config.hint", 4.0, {
      min: 0,
      max: 1_000_000_000,
    }),
    minCoverage: readNumber(source, "minCoverage", "config.hint", 0.5, {
      min: 0,
      max: 1,
    }),
    minQueryChars: readNumber(source, "minQueryChars", "config.hint", 8, {
      min: 0,
      max: 100_000,
      integer: true,
    }),
    minQueryTerms: readNumber(source, "minQueryTerms", "config.hint", 2, {
      min: 0,
      max: 1_000,
      integer: true,
    }),
    maxSummaryChars: readNumber(source, "maxSummaryChars", "config.hint", 80, {
      min: 1,
      max: 100_000,
      integer: true,
    }),
    earlyExit: readBoolean(source, "earlyExit", "config.hint", true),
  };
}

function parseRules(value: unknown): Record<string, string[]> {
  if (value === undefined) return {};
  const source = asObject(value, "config.rules");
  const out: Record<string, string[]> = {};
  for (const [key, item] of Object.entries(source)) {
    if (!Array.isArray(item)) {
      throw new ConfigError(`config.rules.${key} must be an array of strings`);
    }
    const words: string[] = [];
    for (const [index, entry] of item.entries()) {
      if (typeof entry !== "string") {
        throw new ConfigError(`config.rules.${key}[${index}] must be a string`);
      }
      const trimmed = entry.trim();
      if (trimmed) words.push(trimmed);
    }
    // defineProperty keeps keys like "__proto__" as ordinary own keys.
    Object.defineProperty(out, key, {
      value: words,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function parseAliases(value: unknown): string[][] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError("config.aliases must be an array of string arrays");
  }
  const out: string[][] = [];
  for (const [index, group] of value.entries()) {
    if (!Array.isArray(group)) {
      throw new ConfigError(`config.aliases[${index}] must be an array of strings`);
    }
    const words: string[] = [];
    for (const [itemIndex, item] of group.entries()) {
      if (typeof item !== "string") {
        throw new ConfigError(
          `config.aliases[${index}][${itemIndex}] must be a string`,
        );
      }
      const trimmed = item.trim();
      if (trimmed) words.push(trimmed);
    }
    if (words.length > 0) out.push(words);
  }
  return out;
}

/**
 * Case-insensitive exclude check. `exclude` keeps its original case in the
 * loaded config; comparisons must lowercase both sides.
 */
export function isExcluded(exclude: readonly string[], idOrDirName: string): boolean {
  const target = idOrDirName.toLowerCase();
  return exclude.some((entry) => entry.toLowerCase() === target);
}
