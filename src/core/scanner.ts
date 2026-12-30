import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { parseFrontmatter } from "./frontmatter.ts";
import { normalizeDescription } from "./text.ts";
import {
  checkRelativePath,
  isPathInside,
  lstatStamp,
  normalizeForCompare,
  safeRealpath,
} from "./security.ts";
import type { Config, Diagnostic, DiagnosticCode, RootConfig, SkillRecord } from "./types.ts";

export interface ScanResult {
  records: SkillRecord[];
  diagnostics: Diagnostic[];
  entries: number;
  symlinks: number;
  broken: number;
  cacheHits: number;
  cacheMisses: number;
  filesRead: number;
}

interface WalkContext {
  config: Config;
  diagnostics: Diagnostic[];
  records: Map<string, SkillRecord>;
  conflicts: string[];
  seenRealDirs: Set<string>;
  cacheHits: number;
  cacheMisses: number;
  filesRead: number;
  maxSkillsReached: boolean;
  entries: number;
  symlinks: number;
  broken: number;
}

interface RealpathCacheEntry {
  stamp: string;
  real: string;
}

interface ParsedSkill {
  skillStamp: string;
  realStamp: string;
  kind: "file" | "symlink";
  name: string;
  description: string;
  version?: string;
  manualOnly: boolean;
  sizeBytes: number;
  triggers: string[];
  derivedKeywords: string[];
  derivedAliases: string[];
  fileStamp: string;
  diagnostics: Array<{ code: DiagnosticCode; message: string }>;
}

interface SignalSet {
  triggers: string[];
  derivedKeywords: string[];
  derivedAliases: string[];
}

// Module-level caches: they live for the lifetime of the process so repeated
// scanConfig() calls only touch the filesystem for changed entries.
const realpathCache = new Map<string, RealpathCacheEntry>();
const parsedCache = new Map<string, ParsedSkill>();

const IGNORED = new Set(["node_modules", ".git", ".hg", ".svn", ".cache", "dist", "build", "__pycache__"]);
const USE_WHEN = /(?:use when|use for|适用于|当需要|触发)[:：\s]+([^\n.。]{2,120})/gi;

function normalizeId(dirName: string): string {
  const id = dirName
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return id || dirName.toLowerCase();
}

/**
 * Resolves a logical path through the realpath cache. The cache entry is keyed
 * by the normalized logical path and only reused while that entry's own lstat
 * stamp (device/inode/size/mtime/ctime) is unchanged. Failed resolutions are
 * not cached so a previously dangling link can recover.
 */
function cachedRealpath(logical: string): string | null {
  const key = normalizeForCompare(logical);
  const stamp = lstatStamp(logical);
  if (stamp !== null) {
    const cached = realpathCache.get(key);
    if (cached && cached.stamp === stamp) return cached.real;
    if (cached) realpathCache.delete(key);
  }

  const real = safeRealpath(logical);
  if (stamp !== null && real !== null) {
    // Only cache single-hop links. For A -> B -> C, retargeting B leaves A's
    // own stamp unchanged, so a cached C would otherwise survive. Chained
    // links are rare and are re-resolved on every scan.
    let singleHop = true;
    try {
      if (fs.lstatSync(logical).isSymbolicLink()) {
        const raw = fs.readlinkSync(logical);
        const target = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(logical), raw);
        singleHop =
          !fs.lstatSync(target).isSymbolicLink() &&
          normalizeForCompare(path.resolve(target)) === normalizeForCompare(real);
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

/** Drops both process-global caches. Used when a returned record fails revalidation. */
export function clearScanCaches(): void {
  realpathCache.clear();
  parsedCache.clear();
}

function parsedKey(root: RootConfig, skillLogical: string, index: Config["index"], maxFrontmatterBytes: number): string {
  return `${normalizeForCompare(root.path)}\0${normalizeForCompare(skillLogical)}\0${index.bodyPrefixChars}:${index.maxPrefixLines}:${index.maxHeadings}:${index.maxTriggerClauses}:${maxFrontmatterBytes}`;
}

function deriveDomain(realBaseDir: string, allowedReals: string[]): string {
  for (const targetReal of allowedReals) {
    if (isPathInside(targetReal, realBaseDir)) {
      const rel = path.relative(targetReal, realBaseDir);
      const first = rel.split(path.sep)[0];
      if (first) return first;
    }
  }
  const name = path.basename(realBaseDir).toLowerCase();
  for (const prefix of ["nature", "cuda", "scientific", "ppt", "matlab", "drawio", "research"]) {
    if (name.startsWith(`${prefix}-`)) return prefix;
  }
  return "general";
}

function extractSignals(
  bodyPrefix: string,
  limits: { maxLines: number; maxHeadings: number; maxTriggers: number },
): SignalSet {
  const triggers: string[] = [];
  const headings: string[] = [];
  const aliases: string[] = [];
  const lines = bodyPrefix.split(/\r?\n/).slice(0, limits.maxLines);
  for (const line of lines) {
    // Only H1/H2 headings participate; H3+ is body content.
    const h = line.match(/^#{1,2}\s+(.+)$/);
    if (h) {
      if (headings.length >= limits.maxHeadings) continue;
      const text = h[1]!.trim();
      headings.push(text);
      triggers.push(text);
      continue;
    }
    for (const m of line.matchAll(USE_WHEN)) {
      const text = (m[1] ?? "").trim();
      if (text) aliases.push(text);
    }
  }
  const derivedKeywords = [...new Set(headings.flatMap((h) => h.split(/[^A-Za-z0-9_+-]+/)).filter((t) => t.length > 2))].slice(0, 32);
  return {
    triggers: [...new Set(triggers)].slice(0, limits.maxTriggers),
    derivedKeywords,
    derivedAliases: [...new Set(aliases)].slice(0, limits.maxTriggers),
  };
}

/**
 * Decodes UTF-8 without silently replacing invalid bytes. A prefix read can
 * bisect the final multibyte character, so retry with up to three fewer bytes;
 * any remaining failure is a real decode error.
 */
function decodeUtf8(buf: Buffer, allowTruncatedTail: boolean): string | null {
  const maxTrim = allowTruncatedTail ? Math.min(3, buf.length) : 0;
  for (let trim = 0; trim <= maxTrim; trim++) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - trim));
    } catch {
      // try a shorter prefix when the read itself cut a multibyte character
    }
  }
  return null;
}

function readPrefix(file: string, maxBytes: number, fileSize: number): string | null {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return decodeUtf8(buf.subarray(0, n), fileSize > n);
  } finally {
    fs.closeSync(fd);
  }
}

function buildRecord(
  ctx: WalkContext,
  root: RootConfig,
  allowedReals: string[],
  dirLogical: string,
  dirReal: string,
  skillLogical: string,
  skillReal: string,
  sizeBytes: number,
  skillStamp: string | null,
  realStamp: string | null,
  kind: "file" | "symlink",
): SkillRecord | null {
  if (sizeBytes > ctx.config.limits.maxSkillBytes) {
    ctx.diagnostics.push({
      code: "too-large",
      path: skillLogical,
      message: `SKILL.md exceeds ${ctx.config.limits.maxSkillBytes} bytes`,
    });
    return null;
  }

  const key = parsedKey(root, skillLogical, ctx.config.index, ctx.config.limits.maxFrontmatterBytes);
  const cached = parsedCache.get(key);
  const validCached =
    cached &&
    skillStamp !== null &&
    realStamp !== null &&
    cached.skillStamp === skillStamp &&
    cached.realStamp === realStamp &&
    cached.kind === kind
      ? cached
      : undefined;

  let parsed: ParsedSkill;
  if (validCached) {
    ctx.cacheHits += 1;
    parsed = validCached;
  } else {
    ctx.cacheMisses += 1;
    ctx.filesRead += 1;
    let raw: string | null;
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
    const recordDiagnostics: Array<{ code: DiagnosticCode; message: string }> = [];
    if (fm.issues.length) {
      recordDiagnostics.push({
        code: fm.issues.some((i) => i.code === "frontmatter-too-large") ? "frontmatter-too-large" : "invalid-frontmatter",
        message: fm.issues.map((i) => i.message).join("; "),
      });
    }
    const name = typeof fm.data.name === "string" ? fm.data.name.trim() : "";
    const description = typeof fm.data.description === "string" ? normalizeDescription(fm.data.description) : "";
    if (!name || !description) {
      ctx.diagnostics.push(...recordDiagnostics.map((d) => ({ ...d, path: skillLogical })));
      ctx.diagnostics.push({
        code: "invalid-frontmatter",
        path: skillLogical,
        message: "name and description are required",
      });
      parsedCache.delete(key);
      return null;
    }
    const metadata = fm.data.metadata;
    const version =
      metadata && typeof metadata === "object" && typeof (metadata as Record<string, unknown>).version === "string"
        ? ((metadata as Record<string, unknown>).version as string)
        : undefined;
    const signals = extractSignals(fm.body.slice(0, ctx.config.index.bodyPrefixChars), {
      maxLines: ctx.config.index.maxPrefixLines,
      maxHeadings: ctx.config.index.maxHeadings,
      maxTriggers: ctx.config.index.maxTriggerClauses,
    });
    parsed = {
      skillStamp: skillStamp ?? "",
      realStamp: realStamp ?? "",
      kind,
      name,
      description,
      ...(version ? { version } : {}),
      manualOnly: fm.data["disable-model-invocation"] === true,
      sizeBytes,
      triggers: signals.triggers,
      derivedKeywords: signals.derivedKeywords,
      derivedAliases: signals.derivedAliases,
      fileStamp: realStamp ?? String(sizeBytes),
      diagnostics: recordDiagnostics,
    };
    if (skillStamp !== null && realStamp !== null) parsedCache.set(key, parsed);
  }

  for (const d of parsed.diagnostics) {
    ctx.diagnostics.push({ code: d.code, path: skillLogical, message: d.message });
  }

  const dirName = path.basename(dirLogical);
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
    ...(parsed.version ? { version: parsed.version } : {}),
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
    ...(skillReal !== skillLogical ? { linkRealpath: skillReal } : {}),
  };
}

function pushBroken(ctx: WalkContext, logical: string): void {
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
    ...(target ? { target } : {}),
    message: "symlink target does not exist",
  });
}

function walk(
  ctx: WalkContext,
  root: RootConfig,
  rootReal: string,
  allowedReals: string[],
  dirLogical: string,
  dirReal: string,
  depth: number,
): void {
  if (ctx.maxSkillsReached) return;
  if (depth > ctx.config.limits.maxDepth) {
    ctx.diagnostics.push({
      code: "too-deep",
      path: dirLogical,
      message: `directory depth ${depth} exceeds maxDepth ${ctx.config.limits.maxDepth}`,
    });
    return;
  }
  const seenKey = normalizeForCompare(dirReal);
  if (ctx.seenRealDirs.has(seenKey)) return;
  ctx.seenRealDirs.add(seenKey);
  let entries: fs.Dirent[];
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
    if (de.name.startsWith(".") || IGNORED.has(de.name)) continue;
    if (!de.isDirectory() && !de.isSymbolicLink()) continue;
    const safeName = checkRelativePath(de.name);
    const logical = path.join(dirLogical, de.name);
    if (!safeName.ok) {
      ctx.diagnostics.push({
        code: "read-failed",
        path: logical,
        message: `unsafe path segment: ${safeName.reason}`,
      });
      continue;
    }
    let real = path.join(dirReal, de.name);
    if (de.isSymbolicLink()) {
      if (depth === 0) ctx.symlinks += 1;
      const resolved = cachedRealpath(logical);
      if (depth === 0 && !resolved) {
        pushBroken(ctx, logical);
      }
      if (!root.followSymlinks || !resolved) continue;
      real = resolved;
      if (!isPathInside(rootReal, real) && !allowedReals.some((target) => isPathInside(target, real))) {
        ctx.diagnostics.push({ code: "symlink-outside", path: logical, target: real, message: "symlink target is outside the whitelist" });
        continue;
      }
    }
    const skillLogical = path.join(logical, "SKILL.md");
    const skillReal = path.join(real, "SKILL.md");
    const skillStamp = lstatStamp(skillLogical);
    if (skillStamp === null) {
      // A symlink can point at a regular file; never recurse into that.
      if (de.isSymbolicLink()) {
        try {
          if (!fs.statSync(real).isDirectory()) continue;
        } catch {
          if (depth === 0) pushBroken(ctx, logical);
          continue;
        }
      }
      walk(ctx, root, rootReal, allowedReals, logical, real, depth + 1);
      continue;
    }

    // Warm path: an unchanged regular SKILL.md is fully described by its lstat
    // stamp, so it needs no additional stat and no open/read.
    const cachedEntry = parsedCache.get(parsedKey(root, skillLogical, ctx.config.index, ctx.config.limits.maxFrontmatterBytes));
    if (
      cachedEntry &&
      cachedEntry.kind === "file" &&
      cachedEntry.skillStamp === skillStamp &&
      cachedEntry.realStamp === skillStamp
    ) {
      const record = buildRecord(ctx, root, allowedReals, logical, real, skillLogical, skillReal, cachedEntry.sizeBytes, skillStamp, skillStamp, "file");
      if (record) {
        if (ctx.records.size >= ctx.config.limits.maxSkills) {
          ctx.maxSkillsReached = true;
          ctx.diagnostics.push({
            code: "read-failed",
            path: skillLogical,
            message: `maxSkills exceeded (${ctx.config.limits.maxSkills})`,
          });
          return;
        }
        ctx.records.set(record.id, record);
      }
      continue;
    }

    let st: fs.Stats;
    let realStamp: string | null;
    let finalSkillReal = skillReal;
    let kind: "file" | "symlink" = "file";
    try {
      const lstat = fs.lstatSync(skillLogical);
      if (lstat.isSymbolicLink()) {
        if (!root.followSymlinks) continue;
        kind = "symlink";
        const resolved = cachedRealpath(skillLogical);
        if (!resolved) {
          ctx.diagnostics.push({
            code: "broken-symlink",
            path: skillLogical,
            message: "SKILL.md symlink target does not exist",
          });
          continue;
        }
        if (!isPathInside(real, resolved)) {
          ctx.diagnostics.push({ code: "symlink-outside", path: skillLogical, target: resolved, message: "SKILL.md symlink escapes the skill directory" });
          continue;
        }
        finalSkillReal = resolved;
        const finalStat = fs.statSync(finalSkillReal);
        if (!finalStat.isFile()) continue;
        st = finalStat;
        realStamp = lstatStamp(finalSkillReal);
      } else {
        if (!lstat.isFile()) throw new Error("not a file");
        st = lstat;
        // Without a final symlink both paths address the same inode.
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
          message: `maxSkills exceeded (${ctx.config.limits.maxSkills})`,
        });
        return;
      }
      ctx.records.set(record.id, record);
    }
  }
}

export function scanConfig(config: Config): ScanResult {
  const ctx: WalkContext = {
    config,
    diagnostics: [],
    records: new Map(),
    conflicts: [],
    seenRealDirs: new Set(),
    cacheHits: 0,
    cacheMisses: 0,
    filesRead: 0,
    maxSkillsReached: false,
    entries: 0,
    symlinks: 0,
    broken: 0,
  };
  for (const root of config.roots) {
    if (ctx.maxSkillsReached) break;
    const rootReal = safeRealpath(root.path);
    if (!rootReal) {
      ctx.diagnostics.push({ code: "read-failed", path: root.path, message: "root does not exist" });
      continue;
    }
    const allowedReals = root.allowedSymlinkTargets
      .map((target) => safeRealpath(target))
      .filter((target): target is string => Boolean(target));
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
    filesRead: ctx.filesRead,
  };
}
