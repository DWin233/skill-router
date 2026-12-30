import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Catalog } from "../src/core/catalog.ts";
import type { Config } from "../src/core/types.ts";

function baseDir(): string {
  const dir = path.join(os.tmpdir(), "opencode", "skill-router", "hint", `run-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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

function config(root: string): Config {
  return {
    roots: [{ path: root, label: "central", followSymlinks: true, allowedSymlinkTargets: [] }],
    exclude: [],
    search: { defaultLimit: 5, maxLimit: 15, minScore: 1.5 },
    index: {
      bodyPrefixChars: 2048,
      maxPrefixLines: 40,
      maxHeadings: 6,
      maxTriggerClauses: 12,
    },
    rules: {
      "zotero-suite": ["zotero", "文献", "标签", "批量", "论文", "笔记"],
      "matlab-diagnose-parfor": ["matlab", "parfor", "并行", "并行计算"],
      "mermaid-writer": ["mermaid", "流程图", "diagram", "graph"],
    },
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

function fixture(): Catalog {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。");
  makeSkill(root, "matlab-diagnose-parfor", "诊断 MATLAB parfor 并行循环问题，检查变量分类与 worker 配置。Use when matlab parfor 并行。");
  makeSkill(root, "mermaid-writer", "Write Mermaid diagrams inside Markdown. Use when 画流程图 mermaid diagram。");
  makeSkill(root, "manual-only", "Manual only zotero 文献 标签 workflow.", "disable-model-invocation: true\n");
  makeSkill(root, "gardening-notes", "Garden plants watering schedule and seasonal notes.");
  fs.mkdirSync(path.join(root, "zotero-suite", "references"));
  fs.writeFileSync(path.join(root, "zotero-suite", "references", "paper.md"), "x", "utf8");
  return new Catalog(config(root));
}

const POSITIVES: Array<{ query: string; id: string }> = [
  { query: "zotero 批量打标签", id: "zotero-suite" },
  { query: "matlab 并行 parfor", id: "matlab-diagnose-parfor" },
  { query: "画流程图 mermaid", id: "mermaid-writer" },
];

const NEGATIVES = [
  "今天天气怎么样",
  "帮我订机票",
  "解释一下量子纠缠",
  "写一个快速排序",
  "JSON key 排序",
  "React useEffect",
  "随便聊聊",
  "继续",
  "好的",
  "/help",
];

function assertSafeHit(hit: Record<string, unknown>): void {
  assert.equal(typeof hit.score, "number");
  assert.ok((hit.score as number) >= 4, `score below 4: ${String(hit.score)}`);
  assert.equal(typeof hit.coverage, "number");
  assert.ok((hit.coverage as number) >= 0.5, `coverage below 0.5: ${String(hit.coverage)}`);
  assert.equal(typeof hit.summary, "string");
  assert.ok((hit.summary as string).length <= 80, `summary too long: ${(hit.summary as string).length}`);
  assert.equal("description" in hit, false);
  assert.equal("body" in hit, false);
  assert.equal("content" in hit, false);
  assert.equal("baseDir" in hit, false);
}

test("hint returns the expected top-1 for three positive prompts", async () => {
  const catalog = fixture();
  for (const { query, id } of POSITIVES) {
    const hits = await catalog.hint(query);
    assert.ok(hits.length > 0, `no hint for ${query}`);
    assert.equal(hits[0]!.id, id, `wrong top-1 for ${query}: ${hits.map((h) => h.id).join(",")}`);
    assert.ok(hits.length <= 2);
    for (const hit of hits) assertSafeHit(hit as unknown as Record<string, unknown>);
  }
});

test("hint never returns manual-only skills", async () => {
  const catalog = fixture();
  const hits = await catalog.hint("zotero 文献 标签 workflow");
  assert.equal(hits.some((h) => h.id === "manual-only"), false);
});

test("hint is empty for all ten negative prompts", async () => {
  const catalog = fixture();
  for (const query of NEGATIVES) {
    const hits = await catalog.hint(query);
    assert.deepEqual(hits, [], `unexpected hint for ${JSON.stringify(query)}: ${hits.map((h) => h.id).join(",")}`);
  }
});

test("early exit happens before any scan", async () => {
  const missingRoot = path.join(os.tmpdir(), "opencode", "skill-router", "hint-missing", randomUUID());
  assert.equal(fs.existsSync(missingRoot), false);
  const catalog = new Catalog(config(missingRoot));

  assert.deepEqual(await catalog.hint("继续"), []);
  assert.equal(catalog.scanCount, 0);

  assert.deepEqual(await catalog.hint("/help"), []);
  assert.equal(catalog.scanCount, 0);
});

test("earlyExit=false allows a short multi-term prompt to scan", async () => {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。");
  const cfg = config(root);
  cfg.hint.earlyExit = false;
  const catalog = new Catalog(cfg);

  const hits = await catalog.hint("文献 标签");
  assert.equal(catalog.scanCount, 1);
  assert.equal(hits[0]?.id, "zotero-suite");
});

test("hint truncates a long description into summary even when maxSummaryChars is smaller", async () => {
  const root = baseDir();
  const longDesc =
    `Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。 ` +
    "Additional zotero 文献 标签 workflow detail for libraries. ".repeat(8);
  makeSkill(root, "zotero-suite", longDesc);
  const cfg = config(root);
  cfg.hint.maxSummaryChars = 40;
  const catalog = new Catalog(cfg);
  const hits = await catalog.hint("zotero 文献 标签 批量 论文 笔记");
  assert.ok(hits.length > 0);
  const hit = hits[0]!;
  assert.equal(typeof hit.summary, "string");
  assert.ok(hit.summary.length <= 40, `summary length ${hit.summary.length} > 40`);
  assert.ok(hit.summary.length > 0);
  assert.equal("description" in hit, false);
});

test("manual-only skills cannot consume the two hint slots", async () => {
  const root = baseDir();
  makeSkill(root, "zotero-suite", "Zotero 文献库交互单一入口：定位文献、读取论文、整理标签。Use when 用户需要 zotero 文献 标签。");
  for (let i = 0; i < 5; i++) {
    makeSkill(
      root,
      `manual-zotero-${i}`,
      "Zotero 文献 标签 批量 论文 笔记 workflow. Use when zotero 文献 标签 批量 论文 笔记.",
      "disable-model-invocation: true\n",
    );
  }
  const catalog = new Catalog(config(root));
  const hits = await catalog.hint("zotero 文献 标签 批量 论文 笔记");
  assert.equal(hits[0]?.id, "zotero-suite");
  assert.equal(hits.some((h) => h.id.startsWith("manual-zotero")), false);
});
