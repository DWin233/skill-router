import { test } from "node:test";
import assert from "node:assert/strict";

import { fold, parseQuery, summarize, tokenize } from "../src/core/text.ts";
import { createConceptMatcher, defaultConceptGroups } from "../src/core/concepts.ts";
import { createSearchIndex, searchIndex, type RankDoc } from "../src/core/rank.ts";

const docs: RankDoc[] = [
  {
    id: "zotero-suite",
    name: "Zotero Suite",
    description: "Zotero 文献库交互单一入口，支持批量打标签、检索文献与笔记管理。",
    keywords: ["zotero", "文献", "论文", "mineru", "笔记", "标签"],
    triggers: ["批量打标签"],
  },
  {
    id: "ncu-rep-analyzer",
    name: "NCU Report Analyzer",
    description: "分析 Nsight Compute 报告，定位 CUDA kernel 性能瓶颈。",
    keywords: ["ncu", "cuda", "核函数", "性能分析", "瓶颈"],
  },
  {
    id: "matlab-diagnose-parfor",
    name: "MATLAB Diagnose Parfor",
    description: "诊断 MATLAB parfor 并行循环问题，检查变量分类与 worker 配置。",
    keywords: ["matlab", "parfor", "并行", "并行计算"],
  },
  {
    id: "matlab-analyze-data",
    name: "MATLAB Analyze Data",
    description: "MATLAB 数据分析与可视化。",
    keywords: ["matlab", "数据分析"],
  },
  {
    id: "markdown-mermaid-writing",
    name: "Markdown Mermaid Writing",
    description: "Write Mermaid diagrams inside Markdown documents.",
    keywords: ["mermaid", "流程图", "diagram", "graph"],
    triggers: ["画流程图"],
  },
  {
    id: "humanizer-zh",
    name: "Humanizer ZH",
    description: "把生硬的中文改写得更自然，中文润色与降 AI 味。",
    keywords: ["润色", "中文", "humanize", "改写"],
  },
  {
    id: "ppt-master",
    name: "PPT Master",
    description: "制作 PPT、海报与演示文稿。",
    keywords: ["ppt", "海报", "幻灯片", "poster"],
  },
  {
    id: "nature-figure",
    name: "Nature Figure",
    description: "科研绘图与论文插图规范，面向期刊投稿。",
    keywords: ["插图", "配图", "figure", "科研绘图", "论文插图", "scientific figure"],
  },
  {
    id: "mineru-document-extractor",
    name: "MinerU Document Extractor",
    description: "MinerU 解析 PDF 文档，OCR 与结构化提取。",
    keywords: ["mineru", "pdf", "解析", "ocr"],
  },
  {
    id: "general-notes",
    name: "General Notes",
    description: "Miscellaneous notes about project conventions and everyday office work.",
    keywords: ["notes"],
  },
  {
    id: "matlab-enhance-camera-image",
    name: "MATLAB Enhance Camera Image",
    description: "Diagnose and enhance camera image quality using Image Processing Toolbox enhancement functions.",
  },
];

const index = createSearchIndex(docs);
const ids = (rows: Array<{ id: string }>): string[] => rows.map((row) => row.id);

test("fold normalizes width, case and Latin accents", () => {
  assert.equal(fold("MinerU ＰＤＦ"), "mineru pdf");
  assert.equal(fold("Café"), "cafe");
});

test("tokenize splits Latin words and drops English stop words", () => {
  assert.deepEqual(tokenize("Batch tagging with Zotero"), ["batch", "tagging", "zotero"]);
});

test("tokenize segments Chinese and keeps domain words", () => {
  const tokens = tokenize("批量打标签");
  assert.ok(tokens.includes("批量"));
  assert.ok(tokens.includes("标签"));
});

test("tokenize handles mixed Chinese and Latin text", () => {
  const tokens = tokenize("用 CUDA 分析性能");
  assert.ok(tokens.includes("cuda"));
  assert.ok(tokens.includes("性能"));
  assert.equal(tokens.includes("用"), false);
});

test("tokenize honors keepStop and maxTokens", () => {
  const kept = tokenize("use the cuda", { keepStop: true });
  assert.ok(kept.includes("use"));
  assert.ok(kept.includes("the"));
  const many = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  assert.equal(tokenize(many, { maxTokens: 10 }).length, 10);
  assert.ok(tokenize(many).length <= 150);
});

test("parseQuery extracts negatives, phrases and exact ids", () => {
  const raw = '-天气 "论文 插图" @Nature-Figure 中文 润色';
  const parsed = parseQuery(raw);
  assert.deepEqual(parsed.negative, ["天气"]);
  assert.ok(parsed.phrases.includes("论文 插图"));
  assert.equal(parsed.explicitId, "nature-figure");
  assert.ok(parsed.positive.includes("中文"));
  assert.ok(parsed.positive.includes("润色"));
  assert.equal(parsed.raw, raw);
});

test("parseQuery expands positive terms through a concept matcher", () => {
  const matcher = createConceptMatcher([["论文", "paper", "文献"]]);
  const parsed = parseQuery("论文", matcher);
  assert.ok(parsed.positive.includes("paper"));
  assert.equal(parsed.negative.length, 0);
});

test("summarize returns short descriptions unchanged", () => {
  assert.equal(summarize("A short description.", 80), "A short description.");
});

test("summarize stops at a sentence boundary", () => {
  const summary = summarize("Alpha one. Beta two. Gamma three.", 15);
  assert.equal(summary, "Alpha one.");
});

test("summarize pulls a later Chinese fragment into the budget", () => {
  const desc =
    "This skill handles many unrelated tasks. It is verbose and long. It repeats itself often. 中文触发：批量给文献打标签。";
  const summary = summarize(desc, 120);
  assert.ok(summary.length <= 120);
  assert.ok(summary.startsWith("This skill"));
  assert.ok(summary.includes("中文"));
});

test("summarize keeps a later anti-trigger sentence", () => {
  const desc =
    "A fairly long description of a specialized workflow that goes on and on with many details. It keeps going with more filler text to exceed the limit. Do not use for routine coding tasks.";
  const summary = summarize(desc, 140);
  assert.ok(summary.length <= 140);
  assert.match(summary, /Do not/i);
});

test("summarize never exceeds maxChars without sentence breaks", () => {
  const summary = summarize("x".repeat(500), 50);
  assert.ok(summary.length <= 50);
});

test("createConceptMatcher expands aliases and matches whole words", () => {
  const matcher = createConceptMatcher([
    ["论文", "paper", "文献"],
    ["插图", "figure"],
  ]);
  assert.ok(matcher.expand("论文").includes("paper"));
  assert.deepEqual(matcher.match("write a paper"), ["论文"]);
  assert.deepEqual(matcher.match("论文插图").sort(), ["插图", "论文"].sort());
  assert.deepEqual(matcher.match("paperwork"), []);
});

test("defaultConceptGroups loads groups and returns a defensive copy", () => {
  const groups = defaultConceptGroups();
  assert.ok(groups.length >= 20);
  assert.ok(groups.some((group) => group.includes("论文")));
  assert.ok(groups.some((group) => group.includes("插图")));
  const first = groups[0];
  assert.ok(first);
  first.push("__mutated__");
  assert.equal(defaultConceptGroups()[0]?.includes("__mutated__"), false);
});

test("searchIndex returns [] for an empty query", () => {
  assert.deepEqual(searchIndex(index, ""), []);
  assert.deepEqual(searchIndex(index, "   "), []);
});

test("exact @id returns the document even above minScore", () => {
  const hit = searchIndex(index, "@ZOTERO-SUITE", { minScore: 1_000_000 })[0];
  assert.equal(hit?.id, "zotero-suite");
  assert.ok((hit?.score ?? 0) >= 40);
});

test("plain id query receives the query===id bonus", () => {
  const hit = searchIndex(index, "zotero-suite")[0];
  assert.equal(hit?.id, "zotero-suite");
  assert.ok((hit?.score ?? 0) >= 30);
});

const positives: Array<[string, string]> = [
  ["zotero 批量打标签", "zotero-suite"],
  ["cuda ncu 性能瓶颈", "ncu-rep-analyzer"],
  ["matlab 并行 parfor", "matlab-diagnose-parfor"],
  ["画流程图 mermaid", "markdown-mermaid-writing"],
  ["中文润色", "humanizer-zh"],
  ["做 PPT 海报", "ppt-master"],
  ["论文插图", "nature-figure"],
  ["MinerU 解析 PDF", "mineru-document-extractor"],
];

for (const [query, expected] of positives) {
  test(`positive query ranks ${expected}: ${query}`, () => {
    const results = searchIndex(index, query);
    assert.equal(results[0]?.id, expected, ids(results).join(", "));
    assert.ok((results[0]?.score ?? 0) > 1.5);
  });
}

const negatives = ["今天天气怎么样", "帮我订机票", "随便聊聊", "JSON key 排序", "Python 快排"];

for (const query of negatives) {
  test(`negative query returns nothing: ${query}`, () => {
    assert.deepEqual(searchIndex(index, query), []);
  });
}

test("negative terms hard-filter candidate documents", () => {
  const results = searchIndex(index, "zotero -标签");
  assert.equal(results.some((hit) => hit.id === "zotero-suite"), false);
});

test("quoted phrases add a phrase bonus", () => {
  const quoted = searchIndex(index, '"批量打标签"')[0];
  const plain = searchIndex(index, "批量打标签")[0];
  assert.equal(quoted?.id, "zotero-suite");
  assert.ok((quoted?.score ?? 0) > (plain?.score ?? 0));
});

test("coverage reflects how many query terms matched", () => {
  const results = searchIndex(index, "matlab parfor", { minScore: 0 });
  const parfor = results.find((hit) => hit.id === "matlab-diagnose-parfor");
  const analyze = results.find((hit) => hit.id === "matlab-analyze-data");
  assert.equal(parfor?.coverage, 1);
  assert.ok((analyze?.coverage ?? 1) < 1);
  assert.equal(results[0]?.id, "matlab-diagnose-parfor");
});

test("searchIndex applies limit after scoring and filtering", () => {
  const results = searchIndex(index, "matlab parfor", { limit: 1, minScore: 0 });
  assert.deepEqual(ids(results), ["matlab-diagnose-parfor"]);
  assert.equal(searchIndex(index, "matlab parfor", { limit: 0, minScore: 0 }).length, 1);
});

test("searchIndex filters below minScore", () => {
  assert.deepEqual(searchIndex(index, "matlab", { minScore: 1_000_000 }), []);
});

test("description weight is boosted only when keywords are absent", () => {
  const boosted = createSearchIndex([
    { id: "desc-only", name: "Desc Only", description: "量子纠缠的解释与说明。" },
    { id: "desc-kw", name: "Desc KW", description: "量子纠缠的解释与说明。", keywords: ["其他"] },
    { id: "desc-trig", name: "Desc Trig", description: "量子纠缠的解释与说明。", triggers: ["其他"] },
  ]);
  const results = searchIndex(boosted, "量子纠缠", { minScore: 0 });
  const score = new Map(results.map((hit) => [hit.id, hit.score]));
  assert.ok((score.get("desc-only") ?? 0) > (score.get("desc-kw") ?? 0));
  assert.ok((score.get("desc-trig") ?? 0) > (score.get("desc-kw") ?? 0));
});

test("maxDescriptionChars caps the indexed description", () => {
  const longDoc: RankDoc = {
    id: "long-doc",
    name: "Long Doc",
    description: `${"x".repeat(80)}。中文触发词。`,
    keywords: ["long"],
  };
  const capped = createSearchIndex([longDoc], { maxDescriptionChars: 20 });
  assert.deepEqual(searchIndex(capped, "中文", { minScore: 0 }), []);
  const full = createSearchIndex([longDoc]);
  assert.equal(searchIndex(full, "中文", { minScore: 0 })[0]?.id, "long-doc");
});

test("concepts bridge a query across languages", () => {
  const results = searchIndex(index, "paper", { minScore: 0 });
  assert.equal(results[0]?.id, "zotero-suite");
});

test("concept matching keeps a contiguous Chinese phrase after tokenization", () => {
  const results = searchIndex(index, "图像增强", { minScore: 0 });
  assert.equal(results[0]?.id, "matlab-enhance-camera-image");
});
