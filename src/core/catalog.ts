import fs from "node:fs";
import path from "node:path";
import { createConceptMatcher, defaultConceptGroups, type ConceptMatcher } from "./concepts.ts";
import { createSearchIndex, searchIndex, type RankIndex } from "./rank.ts";
import { clearScanCaches, scanConfig } from "./scanner.ts";
import { parseQuery, summarize, tokenize } from "./text.ts";
import { checkRelativePath, isPathInside, lstatStamp, normalizeForCompare, safeRealpath } from "./security.ts";
import type {
  Config,
  Diagnostic,
  HintHit,
  HintOptions,
  ListOptions,
  ListResponse,
  SearchHit,
  SearchOptions,
  SearchResponse,
  SkillLocation,
  SkillRecord,
  StatusReport,
} from "./types.ts";

export class CatalogError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "CatalogError";
  }
}

interface RootPolicy {
  rootReal: string;
  allowedReals: string[];
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function greeting(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (t.length < 2) return true;
  if (t.startsWith("/")) return true;
  return /^(继续|好的|好|ok|okay|yes|no|嗯|谢谢|thanks|thank you|hi|hello|在吗)[\s!！。,.，]*$/.test(t);
}

/**
 * Hint early exit. Runs before any scan so a tiny greeting or a
 * slash command never pays the cold-index cost.
 */
function shouldEarlyExit(text: string, minChars: number): boolean {
  const t = text.trim();
  if (t.length < Math.max(1, minChars)) return true;
  if (t.startsWith("/")) return true;
  return greeting(t);
}

function toRankDoc(r: SkillRecord) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    keywords: r.keywords,
    triggers: r.triggers,
    aliases: r.aliases,
    tags: r.tags,
    derivedKeywords: r.derivedKeywords,
    derivedAliases: r.derivedAliases,
  };
}

/** Trim text to at most maxLength UTF-16 units without splitting a surrogate pair. */
function trimCodePoints(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (maxLength >= text.length) return text;
  const last = text.charCodeAt(maxLength - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength;
  return text.slice(0, end);
}

/** Complete serialized search responses stay within budget. */
function fitBudget(response: SearchResponse, budget: number): SearchResponse {
  let results = response.results;
  const build = (): SearchResponse => ({
    ...response,
    returned: results.length,
    results,
  });
  while (results.length > 0 && JSON.stringify(build()).length > budget) {
    let longest = results[0]!;
    for (const hit of results) {
      if (hit.description.length > longest.description.length) longest = hit;
    }
    if (longest.description.length === 0) {
      results = results.slice(0, -1);
      continue;
    }
    const nextLength = Math.max(0, longest.description.length - 32);
    results = results.map((hit) =>
      hit === longest ? { ...hit, description: trimCodePoints(hit.description, nextLength) } : hit,
    );
  }
  return build();
}

function suggestIds(id: string, records: Map<string, SkillRecord>): string[] {
  const needle = id.trim().toLowerCase();
  if (!needle) return [];
  const scored = [...records.keys()].map((key) => {
    let prefix = 0;
    while (prefix < key.length && prefix < needle.length && key[prefix] === needle[prefix]) prefix++;
    const score =
      (key.includes(needle) ? 20 : 0) +
      (needle.includes(key) ? 10 : 0) +
      prefix * 2 -
      Math.abs(key.length - needle.length) * 0.1;
    return { key, score };
  });
  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, 3)
    .map((item) => item.key);
}

export class Catalog {
  private readonly config: Config;
  private readonly matcher: ConceptMatcher;
  private records = new Map<string, SkillRecord>();
  private searchable: SkillRecord[] = [];
  private excluded = new Set<string>();
  private rootPolicy = new Map<string, RootPolicy>();
  private index: RankIndex | null = null;
  private diagnostics: Diagnostic[] = [];
  private conflicts: string[] = [];
  private entries = 0;
  private symlinks = 0;
  private broken = 0;
  private indexMs = 0;
  private refreshedAt = 0;
  private inflight: Promise<void> | null = null;
  private scans = 0;
  private indexBuilds = 0;
  private indexFingerprint = "";

  constructor(config: Config) {
    this.config = config;
    this.matcher = createConceptMatcher([...defaultConceptGroups(), ...config.aliases]);
  }

  /** Number of completed scans. Lets tests prove a hint short-circuited. */
  get scanCount(): number {
    return this.scans;
  }

  /** Number of rank-index builds. Warm refreshes with unchanged records reuse it. */
  get indexBuildCount(): number {
    return this.indexBuilds;
  }

  private async ensureFresh(force = false): Promise<void> {
    const fresh = this.index !== null && Date.now() - this.refreshedAt < this.config.limits.refreshTtlMs;
    if (fresh && !force) return;
    if (this.inflight) return this.inflight;
    this.inflight = Promise.resolve().then(() => this.doRefresh());
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private async refreshOnce(): Promise<void> {
    // A returned record failed revalidation. Drop scan caches so a retargeted
    // link cannot be served from a stale realpath, then rescan exactly once.
    clearScanCaches();
    await this.ensureFresh(true);
  }

  private doRefresh(): void {
    const started = Date.now();
    const scan = scanConfig(this.config);
    const exclude = new Set(this.config.exclude.map((id) => id.toLowerCase()));
    this.records = new Map(scan.records.map((r) => [r.id, r]));
    this.excluded = new Set(scan.records.filter((r) => exclude.has(r.id.toLowerCase())).map((r) => r.id));
    this.searchable = scan.records.filter((r) => !this.excluded.has(r.id));
    this.diagnostics = scan.diagnostics;
    this.conflicts = [...new Set(scan.diagnostics
      .filter((d) => d.code === "duplicate-id")
      .map((d) => d.message.replace(/^duplicate skill id:\s*/, "")))];
    this.entries = scan.entries;
    this.symlinks = scan.symlinks;
    this.broken = scan.broken;
    this.rootPolicy.clear();
    for (const root of this.config.roots) {
      const rootReal = safeRealpath(root.path);
      if (!rootReal) continue;
      this.rootPolicy.set(normalizeForCompare(root.path), {
        rootReal,
        allowedReals: root.allowedSymlinkTargets
          .map((target) => safeRealpath(target))
          .filter((target): target is string => Boolean(target)),
      });
    }
    // Index only searchable records: excluded skills must not skew N/DF/IDF,
    // and explicit @id lookups are served directly from `records`.
    const fingerprint = `${this.searchable
      .map((r) => `${r.id}\u0000${r.fileStamp}\u0000${r.domain}\u0000${normalizeForCompare(r.realBaseDir)}`)
      .sort()
      .join("\u0001")}\u0002${[...this.excluded].sort().join("\u0001")}`;
    if (this.index === null || fingerprint !== this.indexFingerprint) {
      this.index = createSearchIndex(this.searchable.map(toRankDoc), {
        matcher: this.matcher,
      });
      this.indexFingerprint = fingerprint;
      this.indexBuilds++;
    }
    this.indexMs = Date.now() - started;
    this.refreshedAt = Date.now();
    this.scans++;
  }

  private toHit(id: string, score: number): SearchHit | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      path: rec.skillPath,
      ...(rec.realSkillPath !== rec.skillPath ? { realPath: rec.realSkillPath } : {}),
      domain: rec.domain,
      sizeBytes: rec.sizeBytes,
      score,
      ...(rec.manualOnly ? { manualOnly: true } : {}),
    };
  }

  private toHintHit(id: string, score: number, coverage: number): HintHit | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    return {
      id: rec.id,
      name: rec.name,
      summary: summarize(rec.description, this.config.hint.maxSummaryChars),
      path: rec.skillPath,
      ...(rec.realSkillPath !== rec.skillPath ? { realPath: rec.realSkillPath } : {}),
      domain: rec.domain,
      sizeBytes: rec.sizeBytes,
      score,
      coverage,
      ...(rec.manualOnly ? { manualOnly: true } : {}),
    };
  }

  /**
   * A cache is not an authorization credential. Re-realpath the
   * record, re-check the root/target whitelist, and compare the stat stamp
   * before any hit is returned.
   */
  private verifyRecord(rec: SkillRecord): boolean {
    const policy = this.rootPolicy.get(normalizeForCompare(rec.rootPath));
    if (!policy) return false;
    const real = safeRealpath(rec.skillPath);
    if (!real) return false;
    if (!isPathInside(policy.rootReal, real) && !policy.allowedReals.some((target) => isPathInside(target, real))) {
      return false;
    }
    if (normalizeForCompare(real) !== normalizeForCompare(rec.realSkillPath)) return false;
    const stamp = lstatStamp(real);
    return stamp !== null && (stamp === rec.fileStamp || rec.fileStamp === String(rec.sizeBytes));
  }

  private findRecord(id: string): SkillRecord | undefined {
    const key = id.trim().toLowerCase();
    return (
      this.records.get(key) ??
      [...this.records.values()].find((r) => r.dirName.toLowerCase() === key || r.name.toLowerCase() === key)
    );
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchResponse> {
    if (typeof query !== "string") throw new CatalogError("INVALID_QUERY", "query must be a string");
    if ([...query].length > 4000) throw new CatalogError("INVALID_QUERY", "query exceeds 4000 characters");
    await this.ensureFresh();
    const limit = clamp(opts.limit ?? this.config.search.defaultLimit, 1, this.config.search.maxLimit);
    const q = query.trim();
    if (q === "" || q === "*") {
      const counts = new Map<string, { count: number; sampleIds: string[] }>();
      for (const rec of this.searchable) {
        if (opts.root && rec.root !== opts.root) continue;
        const entry = counts.get(rec.domain) ?? { count: 0, sampleIds: [] };
        entry.count++;
        if (entry.sampleIds.length < 3) entry.sampleIds.push(rec.id);
        counts.set(rec.domain, entry);
      }
      const domains = [...counts.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 15)
        .map(([name, v]) => ({ name, count: v.count, sampleIds: v.sampleIds }));
      const total = opts.root
        ? this.searchable.filter((r) => r.root === opts.root).length
        : this.searchable.length;
      return { totalIndexed: total, returned: 0, results: [], domains };
    }

    let searchable = opts.root ? this.searchable.filter((r) => r.root === opts.root) : this.searchable;
    const buildIndex = (): RankIndex | null =>
      opts.root
        ? createSearchIndex(searchable.map(toRankDoc), {
            matcher: this.matcher,
          })
        : this.index;
    let index = buildIndex();
    if (!index) return { totalIndexed: searchable.length, returned: 0, results: [] };

    const explicitId = parseQuery(q).explicitId;
    if (explicitId !== undefined) {
      const rec = this.findRecord(explicitId);
      if (rec && (!opts.root || rec.root === opts.root)) {
        const score = q.replace(/^@/, "").toLowerCase() === rec.id ? 70 : 40;
        let hit = this.toHit(rec.id, score);
        if (hit && !this.verifyRecord(rec)) {
          await this.refreshOnce();
          const fresh = this.findRecord(explicitId);
          hit =
            fresh && (!opts.root || fresh.root === opts.root) && this.verifyRecord(fresh)
              ? this.toHit(fresh.id, score)
              : null;
        }
        const total = opts.root
          ? this.searchable.filter((r) => r.root === opts.root).length
          : this.searchable.length;
        return fitBudget(
          {
            totalIndexed: total,
            returned: hit ? 1 : 0,
            results: hit ? [hit] : [],
          },
          limit <= 5 ? 4000 : 8000,
        );
      }
    }

    const rank = (): SearchHit[] => {
      if (!index) return [];
      const ranked = searchIndex(index, q, { limit, minScore: this.config.search.minScore });
      return ranked
        .map((r) => this.toHit(r.id, r.score))
        .filter((h): h is SearchHit => h !== null);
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
      if (!index) return { totalIndexed: searchable.length, returned: 0, results: [] };
      hits = rank();
    }
    const results = hits.filter((hit) => {
      const rec = this.records.get(hit.id);
      return rec ? this.verifyRecord(rec) : false;
    });
    return fitBudget(
      { totalIndexed: searchable.length, returned: results.length, results },
      limit <= 5 ? 4000 : 8000,
    );
  }

  async locate(id: string): Promise<SkillLocation> {
    if (typeof id !== "string") throw new CatalogError("INVALID_ID", "id must be a string");
    if (id.trim().length === 0) throw new CatalogError("INVALID_ID", "id must not be empty");
    if (id.length > 200) throw new CatalogError("INVALID_ID", "id exceeds 200 characters");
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
      ...(rec.version ? { version: rec.version } : {}),
      description: rec.description,
      path: rec.skillPath,
      baseDir: rec.baseDir,
      ...(rec.realSkillPath !== rec.skillPath ? { realPath: rec.realSkillPath } : {}),
      ...(rec.realBaseDir !== rec.baseDir ? { realBaseDir: rec.realBaseDir } : {}),
      sizeBytes: rec.sizeBytes,
      topLevelDirs,
      domain: rec.domain,
      ...(rec.manualOnly ? { manualOnly: true } : {}),
      root: rec.root,
    };
  }

  private topLevelDirs(rec: SkillRecord): string[] {
    const out: string[] = [];
    try {
      for (const de of fs.readdirSync(rec.baseDir, { withFileTypes: true })) {
        if (de.name.startsWith(".")) continue;
        if (!de.isDirectory() && !de.isSymbolicLink()) continue;
        if (!checkRelativePath(de.name).ok) continue;
        const logical = path.join(rec.baseDir, de.name);
        if (de.isSymbolicLink()) {
          const real = safeRealpath(logical);
          if (!real || !isPathInside(rec.realBaseDir, real)) continue;
          try {
            if (!fs.statSync(real).isDirectory()) continue;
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

  async hint(text: string, opts: HintOptions = {}): Promise<HintHit[]> {
    if (!this.config.hint.enabled) return [];
    if (typeof text !== "string") return [];
    if ([...text].length > 8000) throw new CatalogError("INVALID_QUERY", "hint text exceeds 8000 characters");
    // Early exit BEFORE ensureFresh: no scan, no TTL bump.
    if (this.config.hint.earlyExit && shouldEarlyExit(text, this.config.hint.minQueryChars)) return [];
    const terms = tokenize(text, { maxTokens: 16 });
    if (terms.length < this.config.hint.minQueryTerms) return [];
    await this.ensureFresh();
    const limit = clamp(opts.limit ?? this.config.hint.limit, 1, 2);
    const build = (): { hits: HintHit[]; stale: boolean } => {
      // Over-fetch so manualOnly/excluded skills cannot consume the two slots.
      const ranked = searchIndex(this.index!, text, {
        limit: Math.max(limit * 32, 64),
        minScore: this.config.hint.minScore,
      });
      const hits: HintHit[] = [];
      let stale = false;
      for (const r of ranked) {
        if (r.coverage < this.config.hint.minCoverage) continue;
        const rec = this.records.get(r.id);
        if (!rec || rec.manualOnly || this.excluded.has(rec.id)) continue;
        if (!this.verifyRecord(rec)) {
          stale = true;
          continue;
        }
        const hit = this.toHintHit(rec.id, r.score, r.coverage);
        if (!hit) continue;
        hits.push(hit);
        if (hits.length >= limit) break;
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

  async status(): Promise<StatusReport> {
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
      indexMs: this.indexMs,
    };
  }

  async list(options: ListOptions = {}): Promise<ListResponse> {
    await this.ensureFresh();
    const source = options.includeExcluded ? [...this.records.values()] : this.searchable;
    const skills = source
      .filter((record) => options.root === undefined || record.root === options.root)
      .filter((record) => options.domain === undefined || record.domain === options.domain)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((record) => ({
        id: record.id,
        root: record.root,
        domain: record.domain,
        path: record.skillPath,
        ...(record.realSkillPath !== record.skillPath ? { realPath: record.realSkillPath } : {}),
        excluded: this.excluded.has(record.id),
      }));
    return { total: source.length, returned: skills.length, skills };
  }

  async refresh(force = false): Promise<{ indexed: number; diagnostics: Diagnostic[] }> {
    await this.ensureFresh(force);
    return { indexed: this.searchable.length, diagnostics: this.diagnostics };
  }
}
