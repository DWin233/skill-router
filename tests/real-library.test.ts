import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Catalog } from "../src/core/catalog.ts";
import type { Config } from "../src/core/types.ts";

// Acceptance test against the real, user-maintained skill library. It never
// hardcodes skill counts: the library drifts (new skills, dangling links), so
// we assert invariants and the presence of a few known key skills instead.
//
// Every test is skipped when the library is not present, so CI on another
// machine stays green. Set SKILL_ROUTER_REAL_LIBRARY to point at a copy.

const CENTRAL = path.resolve(
  process.env.SKILL_ROUTER_REAL_LIBRARY?.trim() || "C:/Users/WJY/.skills-manager/skills",
);
const MATLAB_TARGET = path.resolve(
  "C:/Users/WJY/.matlab/agentic-toolkits/matlab/skills-catalog",
);

const EXCLUDE = [
  "grill-with-docs",
  "handoff",
  "implement-spec",
  "to-tickets",
  "to-spec",
  "tdd",
  "grill-me",
  "wait-what",
  "prototype",
];

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

const libraryPresent = isDirectory(CENTRAL);
const skip = libraryPresent
  ? false
  : `real skill library not found at ${CENTRAL}; set SKILL_ROUTER_REAL_LIBRARY`;

function hasSkill(dirName: string): boolean {
  return isDirectory(path.join(CENTRAL, dirName));
}

// PLAN §4 config. `rules` is part of the intended real-library config, not a
// test-only tweak: a keyworded skill flips `hasExplicitMeta` and loses the
// description boost. Without it `zotero-suite` false-positives on the
// "JSON key 排序" negative hint (its description mentions "JSON 转义").
const config: Config = {
  roots: [
    {
      path: CENTRAL,
      label: "central",
      followSymlinks: true,
      allowedSymlinkTargets: [MATLAB_TARGET],
    },
  ],
  exclude: EXCLUDE,
  search: { defaultLimit: 5, maxLimit: 15, maxSummaryChars: 240, minScore: 1.5 },
  index: {
    bodyPrefixChars: 2048,
    maxPrefixLines: 40,
    maxHeadings: 6,
    maxTriggerClauses: 12,
    maxDescriptionChars: 2400,
    locateDescriptionChars: 2400,
  },
  rules: {
    "zotero-suite": ["zotero", "文献", "论文", "mineru", "笔记", "标签"],
    "ncu-rep-analyzer": ["ncu", "cuda", "核函数", "性能分析", "瓶颈"],
    "nature-figure": ["插图", "配图", "figure", "科研绘图", "论文插图", "scientific figure"],
  },
  aliases: [["文献", "论文", "paper", "zotero", "citation"]],
  limits: {
    maxDepth: 4,
    maxSkills: 2000,
    maxSkillBytes: 131072,
    maxFrontmatterBytes: 8192,
    refreshTtlMs: 30000,
  },
  hint: {
    enabled: true,
    limit: 2,
    minScore: 4.0,
    minCoverage: 0.5,
    minQueryChars: 8,
    minQueryTerms: 2,
    maxSummaryChars: 80,
    earlyExit: true,
  },
};

// One shared catalog for every test: the first async call performs the only
// full scan (TTL keeps it warm), so the whole file does one real-library scan.
const catalog = new Catalog(config);

const SEARCH_HIT_KEYS = new Set([
  "id",
  "name",
  "summary",
  "path",
  "realPath",
  "domain",
  "sizeBytes",
  "score",
  "manualOnly",
]);

const HINT_NEGATIVES = [
  "今天天气怎么样",
  "帮我订机票",
  "解释一下量子纠缠",
  "写一个快速排序",
  "JSON key 排序",
  "Python 快排",
  "React useEffect",
  "随便聊聊",
];

const zoteroSkip = skip || (hasSkill("zotero-suite") ? false : "zotero-suite not in library");
const matlabSkip =
  skip || (hasSkill("matlab-analyze-data") ? false : "matlab-analyze-data not in library");
const entityId = ["ppt-master", "citation-management"].find(hasSkill);
const entitySkip = skip || (entityId ? false : "no entity skill (ppt-master/citation-management)");

test(
  "status satisfies the real-library invariants",
  { skip },
  async () => {
    const status = await catalog.status();

    assert.equal(status.indexed, status.scanned - status.excluded);
    assert.equal(status.conflicts.length, 0);
    assert.ok(status.indexed > 0, "library must index at least one skill");
    assert.ok(status.scanned >= status.indexed);
    assert.ok(status.symlinks >= 0);
    assert.ok(status.broken >= 0);

    for (const diagnostic of status.diagnostics) {
      assert.equal(
        diagnostic.code,
        "broken-symlink",
        `${diagnostic.path}: ${diagnostic.message}`,
      );
    }

    const brokenDiagnostics = status.diagnostics.filter(
      (d) => d.code === "broken-symlink",
    ).length;

    // `broken` only counts top-level dangling entries. A dangling SKILL.md (or
    // an entry nested below the root) would surface as a diagnostic without
    // incrementing `broken`, so assert the safe lower bound and require exact
    // equality only when every broken diagnostic sits directly under the root.
    assert.ok(brokenDiagnostics >= status.broken);
    const allTopLevel = status.diagnostics.every(
      (d) => path.resolve(path.dirname(d.path)).toLowerCase() === CENTRAL.toLowerCase(),
    );
    if (allTopLevel) {
      assert.equal(status.broken, brokenDiagnostics);
    }
  },
);

test(
  "zotero-suite is indexed with a path-only location",
  { skip: zoteroSkip },
  async () => {
    const location = await catalog.locate("zotero-suite");

    assert.ok(fs.existsSync(location.path), `missing SKILL.md: ${location.path}`);
    assert.ok(fs.existsSync(location.baseDir), `missing baseDir: ${location.baseDir}`);
    assert.ok(location.description.trim().length > 0);
    assert.equal("body" in location, false);
    assert.equal("content" in location, false);
    assert.ok(
      location.topLevelDirs.includes("references"),
      `expected references in ${JSON.stringify(location.topLevelDirs)}`,
    );
  },
);

test(
  "a MATLAB junction skill exposes realPath/realBaseDir that both exist",
  { skip: matlabSkip },
  async () => {
    const location = await catalog.locate("matlab-analyze-data");

    assert.ok(location.realPath, "junction skill must expose realPath");
    assert.ok(location.realBaseDir, "junction skill must expose realBaseDir");
    assert.notEqual(location.realPath, location.path);
    assert.notEqual(location.realBaseDir, location.baseDir);
    assert.ok(fs.existsSync(location.realPath!), `missing realPath: ${location.realPath}`);
    assert.ok(fs.existsSync(location.realBaseDir!), `missing realBaseDir: ${location.realBaseDir}`);
    assert.ok(fs.existsSync(location.path));
    assert.ok(fs.existsSync(location.baseDir));
  },
);

test(
  "an entity skill resolves through locate",
  { skip: entitySkip },
  async () => {
    const location = await catalog.locate(entityId!);
    assert.equal(location.id, entityId);
    assert.ok(fs.existsSync(location.path));
    assert.ok(fs.existsSync(location.baseDir));
    assert.ok(location.description.trim().length > 0);
    assert.equal("body" in location, false);
  },
);

test(
  "search returns a bounded path-only payload",
  { skip },
  async () => {
    const response = await catalog.search("zotero 批量打标签");

    assert.ok(response.returned <= 5, `returned ${response.returned} > default limit`);
    assert.equal(response.returned, response.results.length);
    if (hasSkill("zotero-suite")) {
      assert.equal(response.results[0]?.id, "zotero-suite");
    }
    for (const hit of response.results) {
      for (const key of Object.keys(hit)) {
        assert.ok(SEARCH_HIT_KEYS.has(key), `unexpected search hit key: ${key}`);
      }
    }
  },
);

test(
  "locate returns a bounded description and single-level topLevelDirs",
  { skip },
  async () => {
    let id: string | undefined = hasSkill("zotero-suite") ? "zotero-suite" : undefined;
    if (!id) {
      const overview = await catalog.search("");
      id = overview.domains?.[0]?.sampleIds[0];
    }
    assert.ok(id, "library exposes at least one searchable skill");

    const location = await catalog.locate(id);
    assert.ok(location.description.length <= config.index.locateDescriptionChars);
    assert.ok(location.description.length <= 2400);
    for (const entry of location.topLevelDirs) {
      assert.equal(entry.includes("/"), false, `topLevelDirs must not be paths: ${entry}`);
      assert.equal(entry.includes("\\"), false, `topLevelDirs must not be paths: ${entry}`);
      assert.notEqual(entry, ".");
      assert.notEqual(entry, "..");
    }
    assert.equal("body" in location, false);
    assert.equal("content" in location, false);
  },
);

test(
  "hint promotes zotero-suite for a Chinese literature task",
  { skip: zoteroSkip },
  async () => {
    const hits = await catalog.hint("帮我给文献批量打标签");
    assert.ok(hits.length >= 1, "expected at least one hint hit");
    assert.equal(hits[0]?.id, "zotero-suite");

    for (const hit of hits) {
      assert.ok(hit.score >= 4, `hint score ${hit.score} below gate`);
      assert.ok(hit.coverage >= 0.5, `hint coverage ${hit.coverage} below gate`);
      assert.equal("body" in hit, false);
      assert.equal("content" in hit, false);
      assert.equal("baseDir" in hit, false);
    }
  },
);

test(
  "hint stays silent for all PLAN §5.4 negative samples",
  { skip },
  async () => {
    for (const query of HINT_NEGATIVES) {
      const hits = await catalog.hint(query);
      assert.deepEqual(hits, [], `negative hint fired for "${query}": ${JSON.stringify(hits)}`);
    }
  },
);
