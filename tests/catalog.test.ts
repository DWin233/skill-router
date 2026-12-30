import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Catalog, CatalogError } from "../src/core/catalog.ts";
import type { Config } from "../src/core/types.ts";

function baseDir(): string {
  const dir = path.join(os.tmpdir(), "opencode", "skill-router", "catalog", `run-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function makeSkill(root: string, id: string, description: string, extra = ""): void {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\n${extra}---\n\n# ${id}\n\nUse when testing.`,
    "utf8",
  );
}

function config(root: string, exclude: string[] = [], refreshTtlMs = 30000): Config {
  return {
    roots: [{ path: root, label: "central", followSymlinks: true, allowedSymlinkTargets: [] }],
    exclude,
    search: { defaultLimit: 5, maxLimit: 15, minScore: 1.5 },
    index: {
      bodyPrefixChars: 2048,
      maxPrefixLines: 40,
      maxHeadings: 6,
      maxTriggerClauses: 12,
    },
    rules: {},
    aliases: [],
    limits: { maxDepth: 4, maxSkills: 2000, maxSkillBytes: 131072, maxFrontmatterBytes: 8192, refreshTtlMs },
    hint: {
      enabled: true,
      limit: 2,
      minScore: 4,
      minCoverage: 0.5,
      minQueryChars: 8,
      minQueryTerms: 2,
      maxSummaryChars: 80,
      earlyExit: true,
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fixture(): { root: string; catalog: Catalog } {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。");
  makeSkill(root, "nature-figure", "Nature 论文插图、配图、科研绘图。Use when 论文插图。");
  makeSkill(root, "matlab-diagnose-parfor", "Diagnose MATLAB parfor parallel code. Use when matlab parfor 并行。");
  makeSkill(root, "excluded-skill", "Excluded but locatable. Use when excluded.");
  makeSkill(root, "manual-only", "Manual only skill. Use when manual.", "disable-model-invocation: true\n");
  fs.mkdirSync(path.join(root, "zotero-suite", "references"));
  fs.writeFileSync(path.join(root, "zotero-suite", "references", "paper.md"), "x", "utf8");
  return { root, catalog: new Catalog(config(root, ["excluded-skill"])) };
}

test("search returns path/domain/description but no body or baseDir", async () => {
  const { catalog } = fixture();
  const result = await catalog.search("zotero 批量打标签");
  assert.ok(result.results.length > 0);
  assert.equal(result.results[0]!.id, "zotero-suite");
  const hit = result.results[0]!;
  assert.equal(
    hit.description,
    "Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。",
  );
  assert.equal("summary" in hit, false);
  assert.equal(typeof hit.path, "string");
  assert.equal(typeof hit.domain, "string");
  assert.equal("body" in hit, false);
  assert.equal("baseDir" in hit, false);
});

test("search and locate return long whitespace-normalized descriptions in full", async () => {
  const root = baseDir();
  const firstLine = `Use when coordinating long alpha widget pipelines. ${"Detailed checkpoint guidance. ".repeat(12).trim()}`;
  const secondLine = "Final beta paragraph clause.";
  const expected = `${firstLine} ${secondLine}`;
  const dir = path.join(root, "long-desc-skill");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: long-desc-skill\ndescription: >\n  ${firstLine}\n\n  ${secondLine}\n---\n\n# long-desc-skill\n`,
    "utf8",
  );
  assert.ok(expected.length > 240);
  const catalog = new Catalog(config(root));

  const found = await catalog.search("@long-desc-skill");
  assert.equal(found.results[0]?.description, expected);
  assert.equal("summary" in found.results[0]!, false);

  const located = await catalog.locate("long-desc-skill");
  assert.equal(located.description, expected);
});

test("empty query returns domain buckets rather than all skills", async () => {
  const { catalog } = fixture();
  const result = await catalog.search("");
  assert.equal(result.results.length, 0);
  assert.ok(result.domains && result.domains.length > 0);
});

test("locate returns full description and top-level dirs", async () => {
  const { catalog } = fixture();
  const location = await catalog.locate("zotero-suite");
  assert.equal(location.id, "zotero-suite");
  assert.equal(location.path.endsWith("SKILL.md"), true);
  assert.equal(location.baseDir.endsWith("zotero-suite"), true);
  assert.equal(location.topLevelDirs.includes("references"), true);
  assert.equal("body" in location, false);
});

test("locate still works for excluded skills", async () => {
  const { catalog } = fixture();
  const location = await catalog.locate("excluded-skill");
  assert.equal(location.id, "excluded-skill");
});

test("excluded skills stay out of ordinary search but explicit @id returns them", async () => {
  const { catalog } = fixture();
  const ordinary = await catalog.search("excluded");
  assert.equal(ordinary.results.some((r) => r.id === "excluded-skill"), false);
  assert.equal(ordinary.totalIndexed, 4);

  const explicit = await catalog.search("@excluded-skill");
  assert.equal(explicit.results.some((r) => r.id === "excluded-skill"), true);
  // totalIndexed remains the searchable (non-excluded) count.
  assert.equal(explicit.totalIndexed, 4);

  const buckets = await catalog.search("");
  assert.equal(buckets.domains!.some((d) => d.sampleIds.includes("excluded-skill")), false);
});

test("hint returns the zotero skill for a matching prompt", async () => {
  const { catalog } = fixture();
  const hits = await catalog.hint("帮我给文献批量打标签");
  assert.ok(hits.length > 0);
  assert.equal(hits[0]!.id, "zotero-suite");
  assert.equal("body" in hits[0]!, false);
});

test("hint is empty for small talk and manual-only skills", async () => {
  const { catalog } = fixture();
  assert.deepEqual(await catalog.hint("今天天气怎么样"), []);
  assert.deepEqual(await catalog.hint("继续"), []);
  const hits = await catalog.hint("manual only skill");
  assert.equal(hits.some((h) => h.id === "manual-only"), false);
});

test("status reports entries/scanned/indexed/excluded", async () => {
  const { catalog } = fixture();
  const status = await catalog.status();
  assert.equal(status.entries, 5);
  assert.equal(status.scanned, 5);
  assert.equal(status.indexed, 4);
  assert.equal(status.excluded, 1);
});

test("list returns searchable records sorted by id and marks excluded with --all", async () => {
  const { catalog } = fixture();
  const searchable = await catalog.list();
  assert.equal(searchable.total, 4);
  assert.equal(searchable.returned, 4);
  assert.deepEqual(
    searchable.skills.map((skill) => skill.id),
    ["manual-only", "matlab-diagnose-parfor", "nature-figure", "zotero-suite"],
  );
  assert.equal(searchable.skills.some((skill) => skill.id === "excluded-skill"), false);

  const all = await catalog.list({ includeExcluded: true });
  assert.equal(all.total, 5);
  assert.equal(all.returned, 5);
  assert.deepEqual(
    all.skills.map((skill) => [skill.id, skill.excluded]),
    [
      ["excluded-skill", true],
      ["manual-only", false],
      ["matlab-diagnose-parfor", false],
      ["nature-figure", false],
      ["zotero-suite", false],
    ],
  );
});

test("list filters by root and domain", async () => {
  const { catalog } = fixture();
  const byDomain = await catalog.list({ domain: "general" });
  assert.ok(byDomain.skills.length > 0);
  assert.ok(byDomain.skills.every((skill) => skill.domain === "general"));
  assert.equal(byDomain.skills.some((skill) => skill.id === "excluded-skill"), false);

  const allGeneral = await catalog.list({ domain: "general", includeExcluded: true });
  assert.equal(allGeneral.skills.some((skill) => skill.id === "excluded-skill"), true);

  const byRoot = await catalog.list({ root: "central" });
  assert.equal(byRoot.returned, byRoot.total);
  const none = await catalog.list({ root: "missing" });
  assert.equal(none.total, 4);
  assert.equal(none.returned, 0);
});

test("50 concurrent searches on a fresh catalog scan once", async () => {
  const { catalog } = fixture();
  assert.equal(catalog.scanCount, 0);
  await Promise.all(Array.from({ length: 50 }, () => catalog.search("zotero")));
  assert.equal(catalog.scanCount, 1);
});

test("a warm catalog does not rescan within refreshTtlMs", async () => {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口。Use when zotero 文献。");
  const catalog = new Catalog(config(root, [], 60_000));
  await catalog.search("zotero");
  assert.equal(catalog.scanCount, 1);
  await catalog.search("zotero");
  await catalog.locate("zotero-suite");
  await sleep(10);
  assert.equal(catalog.scanCount, 1);
});

test("status rescans after refreshTtlMs expires", async () => {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口。Use when zotero 文献。");
  const catalog = new Catalog(config(root, [], 5));
  await catalog.status();
  assert.equal(catalog.scanCount, 1);
  await sleep(15);
  await catalog.status();
  assert.equal(catalog.scanCount, 2);
});

test("mtime invalidation: a changed description is visible after the TTL", async () => {
  const root = baseDir();
  makeSkill(root, "mutable-skill", "Alpha concept only.");
  const catalog = new Catalog(config(root, [], 1));
  const before = await catalog.locate("mutable-skill");
  assert.equal(before.description, "Alpha concept only.");

  makeSkill(root, "mutable-skill", "Omega concept replacement with extra words.");
  await sleep(15);

  const after = await catalog.locate("mutable-skill");
  assert.equal(after.description, "Omega concept replacement with extra words.");
});

test("forced concurrent refresh plus locate yields a complete old-or-new snapshot", async () => {
  const root = baseDir();
  const oldDesc = "Old complete description for the snapshot test.";
  const newDesc = "New complete description for the snapshot test with more words.";
  makeSkill(root, "snapshot-skill", oldDesc);
  const catalog = new Catalog(config(root, [], 0));
  await catalog.locate("snapshot-skill");

  makeSkill(root, "snapshot-skill", newDesc);
  const [, , located] = await Promise.all([
    catalog.refresh(true),
    catalog.refresh(true),
    catalog.locate("snapshot-skill"),
  ] as const);

  assert.ok(
    located.description === oldDesc || located.description === newDesc,
    `unexpected partial description: ${JSON.stringify(located.description)}`,
  );
  assert.notEqual(located.description, "");

  const final = await catalog.locate("snapshot-skill");
  assert.equal(final.description, newDesc);
});

test("warm refresh reuses the rank index when records are unchanged", async () => {
  const { root, catalog } = fixture();
  await catalog.status();
  assert.equal(catalog.indexBuildCount, 1);

  await catalog.refresh(true);
  assert.equal(catalog.scanCount, 2);
  assert.equal(catalog.indexBuildCount, 1, "unchanged records must reuse the index");

  await sleep(10);
  makeSkill(root, "zotero-suite", "Changed zotero 文献 标签 description for index rebuild.");
  await catalog.refresh(true);
  assert.equal(catalog.scanCount, 3);
  assert.equal(catalog.indexBuildCount, 2, "changed records must rebuild the index");
});

test("250-skill cold index stays under 500 ms and 25 MB heap delta", async () => {
  const root = baseDir();
  for (let i = 0; i < 250; i++) {
    makeSkill(
      root,
      `perf-skill-${i}`,
      `Performance fixture ${i} keyword${i} alpha beta gamma. Use when perf${i} benchmark.`,
    );
  }

  const before = process.memoryUsage().heapUsed;
  const catalog = new Catalog(config(root));
  const started = process.hrtime.bigint();
  await catalog.status();
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const delta = process.memoryUsage().heapUsed - before;

  assert.equal(catalog.scanCount, 1);
  assert.ok(elapsedMs < 500, `cold index took ${elapsedMs.toFixed(1)} ms (limit 500 ms)`);
  assert.ok(
    delta < 25 * 1024 * 1024,
    `heap delta after indexing ${(delta / 1024 / 1024).toFixed(1)} MB exceeds 25 MB`,
  );
});

test("config aliases bridge a query term to another language", async () => {
  const root = baseDir();
  makeSkill(root, "acme-widget-helper", "Assist with 奇异构件 assembly and calibration.");
  const cfg = config(root);
  cfg.aliases = [["acme-widget", "奇异构件"]];
  const catalog = new Catalog(cfg);
  const result = await catalog.search("acme-widget");
  assert.equal(result.results[0]?.id, "acme-widget-helper");
});

test("search responses respect the 5/15 result budgets", async () => {
  const root = baseDir();
  for (let i = 0; i < 15; i++) {
    makeSkill(
      root,
      `budget-skill-${i}`,
      `budget fixture ${i} ${"lorem ipsum dolor sit amet ".repeat(12)}`,
    );
  }
  const catalog = new Catalog(config(root));
  const five = await catalog.search("budget fixture", { limit: 5 });
  assert.equal(five.returned, five.results.length);
  assert.ok(JSON.stringify(five).length <= 4000, `5-result payload ${JSON.stringify(five).length} > 4000`);

  const fifteen = await catalog.search("budget fixture", { limit: 15 });
  assert.equal(fifteen.returned, fifteen.results.length);
  assert.ok(fifteen.returned > 5);
  assert.ok(JSON.stringify(fifteen).length <= 8000, `15-result payload ${JSON.stringify(fifteen).length} > 8000`);
});

test("search keeps full descriptions within the 4000/8000 budgets", async () => {
  const root = baseDir();
  const shortDescriptions = new Map<string, string>();
  for (let i = 0; i < 15; i++) {
    const description = `budget fixture ${i} ${"x".repeat(184)}`;
    shortDescriptions.set(`short-budget-${i}`, description);
    makeSkill(root, `short-budget-${i}`, description);
  }
  const catalog = new Catalog(config(root));

  const five = await catalog.search("budget fixture", { limit: 5 });
  assert.equal(five.results.length, 5);
  assert.ok(JSON.stringify(five).length <= 4000, `5-result payload ${JSON.stringify(five).length} > 4000`);
  assert.ok(JSON.stringify(five).length > 2000, "5-result test must exceed the old budget");
  for (const hit of five.results) {
    assert.equal(hit.description, shortDescriptions.get(hit.id));
  }

  const fifteen = await catalog.search("budget fixture", { limit: 15 });
  assert.equal(fifteen.results.length, 15);
  assert.ok(JSON.stringify(fifteen).length <= 8000, `15-result payload ${JSON.stringify(fifteen).length} > 8000`);
  assert.ok(JSON.stringify(fifteen).length > 4000, "15-result test must exceed the old budget");
  for (const hit of fifteen.results) {
    assert.equal(hit.description, shortDescriptions.get(hit.id));
  }
});

test("fitBudget trims oversized descriptions as a safety fallback", async () => {
  const root = baseDir();
  const fullLength = 3000;
  for (let i = 0; i < 5; i++) {
    makeSkill(root, `huge-budget-${i}`, `budget fixture ${i} ${"x".repeat(fullLength)}`);
  }
  const catalog = new Catalog(config(root));
  const five = await catalog.search("budget fixture", { limit: 5 });
  const serialized = JSON.stringify(five);
  assert.equal(five.results.length, 5);
  assert.ok(serialized.length <= 4000, `trimmed 5-result payload ${serialized.length} > 4000`);
  for (const hit of five.results) {
    assert.ok(hit.description.length < fullLength, "oversized description was not trimmed");
  }
});

test("fitBudget trims descriptions without splitting surrogate pairs", async () => {
  const root = baseDir();
  const prefix = "budget ";
  const astral = "\u{1F600}".repeat(800);
  const description = `${prefix}${astral}!`;
  for (let i = 0; i < 5; i++) {
    makeSkill(root, `astral-budget-${i}`, description);
  }
  const catalog = new Catalog(config(root));
  const five = await catalog.search("budget", { limit: 5 });
  assert.equal(five.results.length, 5);
  assert.ok(JSON.stringify(five).length <= 4000, "trimmed payload exceeded budget");
  for (const hit of five.results) {
    assert.ok(hit.description.length < description.length, "oversized description was not trimmed");
    assert.equal(hasLoneSurrogate(hit.description), false, "trimmed description contains a lone surrogate");
  }
});

test("fitBudget drops trailing results when empty descriptions still exceed the budget", async () => {
  const root = baseDir();
  for (let i = 0; i < 15; i++) {
    const dirName = `drop-fallback-${String(i).padStart(2, "0")}-${"d".repeat(44)}`;
    makeSkill(root, dirName, `budget fixture ${i}`);
    const skillFile = path.join(root, dirName, "SKILL.md");
    const raw = fs.readFileSync(skillFile, "utf8").replace(/^name:.*$/m, `name: ${"n".repeat(600)}`);
    fs.writeFileSync(skillFile, raw, "utf8");
  }
  const catalog = new Catalog(config(root));
  const fifteen = await catalog.search("drop fallback", { limit: 15 });
  const serialized = JSON.stringify(fifteen);
  assert.ok(fifteen.results.length > 0, "expected at least one result to remain");
  assert.ok(fifteen.results.length < 15, "expected trailing results to be dropped");
  assert.equal(fifteen.returned, fifteen.results.length);
  assert.ok(serialized.length <= 8000, `dropped 15-result payload ${serialized.length} > 8000`);
  for (const hit of fifteen.results) {
    assert.equal(hit.description, "", "expected descriptions to be trimmed to empty before dropping");
  }
});

test("locate revalidates a retargeted junction and drops a stale path", async () => {
  const root = baseDir();
  const allowed = path.join(root, "allowed");
  const outside = path.join(root, "outside");
  makeSkill(allowed, "a-skill", "Allowed alpha skill with enough text.");
  makeSkill(allowed, "b-skill", "Allowed beta skill with enough text.");
  makeSkill(outside, "a-skill", "Outside skill that must never be served.");
  const rootDir = path.join(root, "library");
  fs.mkdirSync(rootDir, { recursive: true });
  const link = path.join(rootDir, "linked");
  fs.symlinkSync(path.join(allowed, "a-skill"), link, "junction");

  const cfg = config(rootDir);
  cfg.roots[0]!.allowedSymlinkTargets = [allowed];
  const catalog = new Catalog(cfg);
  const first = await catalog.locate("linked");
  assert.equal(first.realBaseDir, path.join(allowed, "a-skill"));

  fs.unlinkSync(link);
  fs.symlinkSync(path.join(allowed, "b-skill"), link, "junction");
  const second = await catalog.locate("linked");
  assert.equal(second.realBaseDir, path.join(allowed, "b-skill"));

  fs.unlinkSync(link);
  fs.symlinkSync(path.join(outside, "a-skill"), link, "junction");
  await assert.rejects(
    () => catalog.locate("linked"),
    (error: unknown) => error instanceof CatalogError && error.code === "SKILL_NOT_FOUND",
  );
});

test("empty query with a root filter reports that root's count", async () => {
  const rootA = baseDir();
  const rootB = baseDir();
  makeSkill(rootA, "root-a-skill", "Alpha root skill.");
  makeSkill(rootB, "root-b-skill", "Beta root skill.");
  makeSkill(rootB, "root-b-second", "Beta second root skill.");
  const cfg = config(rootA);
  cfg.roots.push({ path: rootB, label: "second", followSymlinks: true, allowedSymlinkTargets: [] });
  const catalog = new Catalog(cfg);
  const overview = await catalog.search("", { root: "second" });
  assert.equal(overview.totalIndexed, 2);
});

test("two roots sharing a label keep isolated verification policies", async () => {
  const rootA = baseDir();
  const rootB = baseDir();
  makeSkill(rootA, "alpha-same-label", "Alpha skill in root A.");
  makeSkill(rootB, "beta-same-label", "Beta skill in root B.");
  const cfg = config(rootA);
  cfg.roots.push({ path: rootB, label: "central", followSymlinks: true, allowedSymlinkTargets: [] });
  const catalog = new Catalog(cfg);

  const alpha = await catalog.locate("alpha-same-label");
  const beta = await catalog.locate("beta-same-label");
  assert.equal(alpha.path.startsWith(rootA), true);
  assert.equal(beta.path.startsWith(rootB), true);
});

test("locate suggests close ids when a skill is missing", async () => {  const { catalog } = fixture();
  await assert.rejects(
    () => catalog.locate("zotero-suiet"),
    (error: unknown) =>
      error instanceof CatalogError &&
      error.code === "SKILL_NOT_FOUND" &&
      /did you mean/.test(error.message) &&
      /zotero-suite/.test(error.message),
  );
});

test("input caps reject oversized queries and hint text", async () => {
  const { catalog } = fixture();
  await assert.rejects(
    () => catalog.search("x".repeat(4001)),
    (error: unknown) => error instanceof CatalogError && error.code === "INVALID_QUERY",
  );
  await assert.rejects(
    () => catalog.hint("x".repeat(8001)),
    (error: unknown) => error instanceof CatalogError && error.code === "INVALID_QUERY",
  );
});

test("topLevelDirs omits symlinks to regular files", async () => {
  const root = baseDir();
  makeSkill(root, "alpha", "Alpha skill for topLevelDirs.");
  fs.writeFileSync(path.join(root, "alpha", "notes.md"), "# notes\n", "utf8");
  fs.symlinkSync(path.join(root, "alpha", "notes.md"), path.join(root, "alpha", "notes-link"), "file");
  const catalog = new Catalog(config(root));
  const location = await catalog.locate("alpha");
  assert.equal(location.topLevelDirs.includes("notes-link"), false);
  assert.equal(location.topLevelDirs.includes("notes.md"), false);
});
