import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { scanConfig } from "../src/core/scanner.ts";
import type { Config } from "../src/core/types.ts";

function baseDir(): string {
  const dir = path.join(os.tmpdir(), "opencode", "skill-router", "scanner", `run-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function skill(root: string, name: string, description = "Use when doing test work"): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nUse when testing scanner.`,
    "utf8",
  );
}

function config(root: string, allowed: string[] = []): Config {
  return {
    roots: [{ path: root, label: "central", followSymlinks: true, allowedSymlinkTargets: allowed }],
    exclude: [],
    search: { defaultLimit: 5, maxLimit: 15, maxSummaryChars: 240, minScore: 1.5 },
    index: {
      bodyPrefixChars: 2048,
      maxPrefixLines: 40,
      maxHeadings: 6,
      maxTriggerClauses: 12,
      maxDescriptionChars: 2400,
      locateDescriptionChars: 2400,
    },
    rules: {},
    aliases: [],
    limits: { maxDepth: 4, maxSkills: 2000, maxSkillBytes: 131072, maxFrontmatterBytes: 8192, refreshTtlMs: 30000 },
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

test("scans an entity skill and preserves logical and real paths", () => {
  const root = baseDir();
  skill(root, "alpha-demo");
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.id, "alpha-demo");
  assert.equal(result.records[0]!.baseDir, path.join(root, "alpha-demo"));
  assert.equal(result.records[0]!.realBaseDir, path.join(root, "alpha-demo"));
  assert.equal(result.entries, 1);
  assert.equal(result.broken, 0);
});

test("counts and diagnoses a broken top-level symlink", () => {
  const root = baseDir();
  skill(root, "alpha-demo");
  const link = path.join(root, "broken-skill");
  fs.symlinkSync(path.join(root, "missing-target"), link, "junction");
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 1);
  assert.equal(result.symlinks, 1);
  assert.equal(result.broken, 1);
  assert.equal(result.diagnostics.some((d) => d.code === "broken-symlink"), true);
});

test("follows a whitelisted junction and derives category domain", () => {
  const root = baseDir();
  const targetRoot = path.join(root, "catalog");
  const target = path.join(targetRoot, "wireless-communications", "matlab-demo");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "SKILL.md"), "---\nname: matlab-demo\ndescription: demo\n---\nbody", "utf8");
  const linkRoot = path.join(root, "skills");
  fs.mkdirSync(linkRoot, { recursive: true });
  fs.symlinkSync(target, path.join(linkRoot, "matlab-demo"), "junction");
  const result = scanConfig(config(linkRoot, [targetRoot]));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.domain, "wireless-communications");
  assert.equal(result.records[0]!.realBaseDir, target);
});

test("rejects a junction outside the whitelist", () => {
  const root = baseDir();
  const outside = path.join(root, "outside", "skill");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "SKILL.md"), "---\nname: skill\ndescription: d\n---\nbody", "utf8");
  const linkRoot = path.join(root, "skills");
  fs.mkdirSync(linkRoot, { recursive: true });
  fs.symlinkSync(outside, path.join(linkRoot, "outside-skill"), "junction");
  const result = scanConfig(config(linkRoot, []));
  assert.equal(result.records.length, 0);
  assert.equal(result.diagnostics.some((d) => d.code === "symlink-outside"), true);
});

test("ignores dot directories and missing SKILL.md", () => {
  const root = baseDir();
  skill(root, "alpha");
  fs.mkdirSync(path.join(root, ".hidden"), { recursive: true });
  fs.mkdirSync(path.join(root, "not-a-skill"), { recursive: true });
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.id, "alpha");
});

test("normalizes MinerU style directory names", () => {
  const root = baseDir();
  const dir = path.join(root, "MinerU-Document-Extractor");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: MinerU Document Extractor\ndescription: d\n---\nbody", "utf8");
  const result = scanConfig(config(root));
  assert.equal(result.records[0]!.id, "mineru-document-extractor");
  assert.equal(result.records[0]!.name, "MinerU Document Extractor");
});

test("records manualOnly from disable-model-invocation", () => {
  const root = baseDir();
  const dir = path.join(root, "manual-only");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: manual-only\ndescription: d\ndisable-model-invocation: true\n---\nbody", "utf8");
  const result = scanConfig(config(root));
  assert.equal(result.records[0]!.manualOnly, true);
});

test("reports duplicate ids across roots, first wins", () => {
  const rootA = baseDir();
  const rootB = baseDir();
  skill(rootA, "same-id");
  skill(rootB, "same-id");
  const cfg = config(rootA);
  cfg.roots.push({ path: rootB, label: "second", followSymlinks: true, allowedSymlinkTargets: [] });
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 1);
  assert.equal(result.diagnostics.some((d) => d.code === "duplicate-id"), true);
});

test("second scan reuses cache without reading SKILL.md", () => {
  const root = baseDir();
  skill(root, "alpha-cache", "Use when checking the cache");
  skill(root, "beta-cache", "Use when checking the cache too");
  const cfg = config(root);

  const cold = scanConfig(cfg);
  assert.equal(cold.records.length, 2);
  assert.equal(cold.filesRead, 2);
  assert.equal(cold.cacheHits, 0);
  assert.equal(cold.cacheMisses, 2);

  const warm = scanConfig(cfg);
  assert.equal(warm.records.length, 2);
  assert.equal(warm.filesRead, 0);
  assert.ok(warm.cacheHits > 0, "expected parsed-signal cache hits");
  assert.equal(warm.cacheMisses, 0);

  const pick = (records: typeof cold.records) =>
    records
      .map((r) => ({ id: r.id, description: r.description, skillPath: r.skillPath, realSkillPath: r.realSkillPath }))
      .sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(pick(warm.records), pick(cold.records));
});

test("modifying SKILL.md invalidates the cache entry and rereads it", () => {
  const root = baseDir();
  const dir = path.join(root, "changing-skill");
  const file = path.join(dir, "SKILL.md");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, "---\nname: changing-skill\ndescription: first description\n---\n\n# changing-skill\n", "utf8");

  const cfg = config(root);
  const cold = scanConfig(cfg);
  assert.equal(cold.records[0]!.description, "first description");

  const warm = scanConfig(cfg);
  assert.equal(warm.filesRead, 0);

  fs.writeFileSync(file, "---\nname: changing-skill\ndescription: second description\n---\n\n# changing-skill\n", "utf8");
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(file, future, future);

  const changed = scanConfig(cfg);
  assert.equal(changed.records.length, 1);
  assert.equal(changed.records[0]!.description, "second description");
  assert.ok(changed.cacheMisses > warm.cacheMisses, "expected a cache miss after modifying the file");
  assert.equal(changed.filesRead, 1);
});

test("resolves chained symlinks in an allowed target and derives category domain", () => {
  const root = baseDir();
  const targetRoot = path.join(root, "catalog");
  const realSkill = path.join(targetRoot, "wireless-communications", "matlab-chain");
  fs.mkdirSync(realSkill, { recursive: true });
  fs.writeFileSync(path.join(realSkill, "SKILL.md"), "---\nname: matlab-chain\ndescription: chained\n---\nbody", "utf8");

  const aliasDir = path.join(targetRoot, "aliases");
  fs.mkdirSync(aliasDir, { recursive: true });
  const innerLink = path.join(aliasDir, "matlab-chain");
  fs.symlinkSync(realSkill, innerLink, "junction");

  const skillsRoot = path.join(root, "skills");
  fs.mkdirSync(skillsRoot, { recursive: true });
  fs.symlinkSync(innerLink, path.join(skillsRoot, "matlab-chain"), "junction");

  const result = scanConfig(config(skillsRoot, [targetRoot]));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.domain, "wireless-communications");
  assert.equal(result.records[0]!.realBaseDir, realSkill);
  assert.equal(result.records[0]!.baseDir, path.join(skillsRoot, "matlab-chain"));
});

test("accepts a SKILL.md symlink that stays inside its skill directory", () => {
  const root = baseDir();
  const dir = path.join(root, "linked-inside");
  fs.mkdirSync(dir, { recursive: true });
  const realFile = path.join(dir, "real-skill.md");
  fs.writeFileSync(realFile, "---\nname: linked-inside\ndescription: inside link\n---\nbody", "utf8");
  fs.symlinkSync(realFile, path.join(dir, "SKILL.md"), "file");

  const result = scanConfig(config(root));
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.id, "linked-inside");
  assert.equal(result.records[0]!.skillPath, path.join(dir, "SKILL.md"));
  assert.equal(result.records[0]!.realSkillPath, fs.realpathSync.native(realFile));
  assert.equal(result.diagnostics.some((d) => d.code === "symlink-outside"), false);
});

test("rejects a SKILL.md symlink that escapes its skill directory", () => {
  const root = baseDir();
  const dir = path.join(root, "linked-outside");
  fs.mkdirSync(dir, { recursive: true });
  const outsideFile = path.join(root, "outside-skill.md");
  fs.writeFileSync(outsideFile, "---\nname: linked-outside\ndescription: outside link\n---\nbody", "utf8");
  fs.symlinkSync(outsideFile, path.join(dir, "SKILL.md"), "file");

  const result = scanConfig(config(root));
  assert.equal(result.records.length, 0);
  assert.equal(result.diagnostics.some((d) => d.code === "symlink-outside"), true);
});

test("stops indexing beyond maxDepth and emits a too-deep diagnostic", () => {
  const root = baseDir();
  let nested = root;
  for (const segment of ["a", "b", "c", "d"]) {
    nested = path.join(nested, segment);
    fs.mkdirSync(nested, { recursive: true });
  }
  skill(nested, "too-deep-skill");

  const cfg = config(root);
  cfg.limits.maxDepth = 2;
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 0);
  assert.equal(result.diagnostics.some((d) => d.code === "too-deep"), true);
});

test("indexes skills from multiple roots", () => {
  const rootA = baseDir();
  const rootB = baseDir();
  skill(rootA, "root-a-skill");
  skill(rootB, "root-b-skill");
  const cfg = config(rootA);
  cfg.roots.push({ path: rootB, label: "second", followSymlinks: true, allowedSymlinkTargets: [] });

  const result = scanConfig(cfg);
  assert.deepEqual(
    result.records.map((r) => r.id).sort(),
    ["root-a-skill", "root-b-skill"],
  );
  assert.equal(result.records.find((r) => r.id === "root-b-skill")!.root, "second");
});

test("hot rescan of 200 skills stays under the 80 ms gate", () => {
  const root = baseDir();
  for (let i = 0; i < 200; i++) {
    skill(root, `hot-skill-${String(i).padStart(3, "0")}`, "Use when scanning many skills");
  }
  const cfg = config(root);

  const coldStart = performance.now();
  const cold = scanConfig(cfg);
  const coldMs = performance.now() - coldStart;
  assert.equal(cold.records.length, 200);
  assert.equal(cold.filesRead, 200);

  const warmStart = performance.now();
  const warm = scanConfig(cfg);
  const warmMs = performance.now() - warmStart;

  assert.equal(warm.records.length, 200);
  assert.equal(warm.filesRead, 0);
  assert.equal(warm.cacheHits, 200);
  assert.ok(warmMs < 80, `warm rescan took ${warmMs.toFixed(1)} ms (cold ${coldMs.toFixed(1)} ms), gate is 80 ms`);
});

test("enforces maxSkills and reports read-failed", () => {
  const root = baseDir();
  skill(root, "limit-a");
  skill(root, "limit-b");
  skill(root, "limit-c");
  const cfg = config(root);
  cfg.limits.maxSkills = 2;

  const result = scanConfig(cfg);
  assert.equal(result.records.length, 2);
  assert.equal(
    result.diagnostics.some((d) => d.code === "read-failed" && d.message.includes("maxSkills exceeded")),
    true,
  );
});

test("keeps real paths canonical under a symlinked container", () => {
  const root = baseDir();
  const targetRoot = path.join(root, "target-root");
  skill(path.join(targetRoot, "category"), "nested-skill");
  fs.mkdirSync(path.join(root, "skills"), { recursive: true });
  fs.symlinkSync(targetRoot, path.join(root, "skills", "container"), "junction");

  const result = scanConfig(config(path.join(root, "skills"), [targetRoot]));
  assert.equal(result.records.length, 1);
  const record = result.records[0]!;
  assert.equal(record.baseDir, path.join(root, "skills", "container", "category", "nested-skill"));
  assert.equal(record.realBaseDir, path.join(targetRoot, "category", "nested-skill"));
  assert.equal(record.realSkillPath, path.join(targetRoot, "category", "nested-skill", "SKILL.md"));
  assert.equal(record.domain, "category");
});

test("ignores regular files under a root without read-failed noise", () => {
  const root = baseDir();
  skill(root, "alpha");
  fs.writeFileSync(path.join(root, "README.md"), "# not a skill\n", "utf8");
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 1);
  assert.equal(result.diagnostics.length, 0);
});

test("followSymlinks=false skips a SKILL.md symlink", () => {
  const root = baseDir();
  const dir = path.join(root, "linked-skill");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "real.md"), "---\nname: linked-skill\ndescription: d\n---\nbody", "utf8");
  fs.symlinkSync(path.join(dir, "real.md"), path.join(dir, "SKILL.md"), "file");
  const cfg = config(root);
  cfg.roots[0]!.followSymlinks = false;
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 0);
  assert.equal(result.diagnostics.some((d) => d.code === "symlink-outside"), false);
});

test("a dangling SKILL.md symlink is broken-symlink, not symlink-outside", () => {
  const root = baseDir();
  const dir = path.join(root, "dangling-skill");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(dir, "missing.md"), path.join(dir, "SKILL.md"), "file");
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 0);
  assert.equal(
    result.diagnostics.some((d) => d.code === "broken-symlink" && d.path.includes("SKILL.md")),
    true,
  );
  assert.equal(result.diagnostics.some((d) => d.code === "symlink-outside"), false);
});

test("body prefix and line limits gate trigger extraction", () => {
  const root = baseDir();
  const dir = path.join(root, "prefix-skill");
  fs.mkdirSync(dir, { recursive: true });
  const padding = "x".repeat(80);
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: prefix-skill\ndescription: d\n---\n${padding}\n## HiddenHeading\nUse when hidden trigger\n`,
    "utf8",
  );
  const cfg = config(root);
  cfg.index.bodyPrefixChars = 32;
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.triggers.includes("HiddenHeading"), false);
  assert.equal(result.records[0]!.derivedAliases.includes("hidden trigger"), false);
});

test("rejects invalid UTF-8 with read-failed and no record", () => {
  const root = baseDir();
  const dir = path.join(root, "bad-utf8");
  fs.mkdirSync(dir, { recursive: true });
  const head = Buffer.from("---\nname: bad-utf8\ndescription: d\n---\n", "utf8");
  fs.writeFileSync(path.join(dir, "SKILL.md"), Buffer.concat([head, Buffer.from([0xff, 0xfe, 0xfd])]));
  const result = scanConfig(config(root));
  assert.equal(result.records.length, 0);
  assert.equal(
    result.diagnostics.some((d) => d.code === "read-failed" && d.message.includes("UTF-8")),
    true,
  );
});

test("a retargeted chained symlink is re-resolved", () => {
  const root = baseDir();
  const allowed = path.join(root, "allowed");
  skill(allowed, "c-target");
  skill(allowed, "d-target");
  const b = path.join(root, "b-link");
  const a = path.join(root, "a-link");
  fs.symlinkSync(path.join(allowed, "c-target"), b, "junction");
  fs.symlinkSync(b, a, "junction");
  fs.mkdirSync(path.join(root, "skills"), { recursive: true });
  fs.symlinkSync(a, path.join(root, "skills", "chained"), "junction");

  const cfg = config(path.join(root, "skills"), [allowed]);
  const first = scanConfig(cfg);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0]!.realBaseDir, path.join(allowed, "c-target"));

  fs.unlinkSync(b);
  fs.symlinkSync(path.join(allowed, "d-target"), b, "junction");
  const second = scanConfig(cfg);
  assert.equal(second.records.length, 1);
  assert.equal(second.records[0]!.realBaseDir, path.join(allowed, "d-target"));
});

test("maxPrefixLines and H1/H2-only heading extraction are enforced", () => {
  const root = baseDir();
  const dir = path.join(root, "heading-skill");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    [
      "---",
      "name: heading-skill",
      "description: d",
      "---",
      "### NotATrigger",
      "filler line one",
      "filler line two",
      "## BeyondLineLimit",
      "body",
    ].join("\n"),
    "utf8",
  );
  const cfg = config(root);
  cfg.index.maxPrefixLines = 3;
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]!.triggers.includes("NotATrigger"), false);
  assert.equal(result.records[0]!.triggers.includes("BeyondLineLimit"), false);
});

test("a multibyte character bisected by the prefix read is trimmed, not rejected", () => {
  const root = baseDir();
  const dir = path.join(root, "utf8-tail");
  fs.mkdirSync(dir, { recursive: true });
  const head = "---\nname: utf8-tail\ndescription: d\n---\n";
  // Arrange the read limit to stop one byte inside the 3-byte character.
  const limit = 64 + 10;
  const ascii = "a".repeat(Math.max(0, limit - Buffer.byteLength(head) - 1));
  fs.writeFileSync(path.join(dir, "SKILL.md"), `${head}${ascii}中`, "utf8");
  const cfg = config(root);
  cfg.limits.maxFrontmatterBytes = 64;
  cfg.index.bodyPrefixChars = 10;
  const result = scanConfig(cfg);
  assert.equal(result.records.length, 1);
  assert.equal(result.diagnostics.some((d) => d.code === "read-failed"), false);
});

test("a deleted junction target is reported broken on a warm scan", () => {
  const root = baseDir();
  const allowed = path.join(root, "allowed");
  skill(allowed, "target-skill");
  const library = path.join(root, "library");
  fs.mkdirSync(library, { recursive: true });
  const link = path.join(library, "linked");
  fs.symlinkSync(path.join(allowed, "target-skill"), link, "junction");
  const cfg = config(library, [allowed]);

  const first = scanConfig(cfg);
  assert.equal(first.records.length, 1);
  assert.equal(first.broken, 0);

  fs.rmSync(path.join(allowed, "target-skill"), { recursive: true, force: true });
  const second = scanConfig(cfg);
  assert.equal(second.records.length, 0);
  assert.equal(second.broken, 1);
  assert.equal(second.diagnostics.some((d) => d.code === "broken-symlink"), true);
});
