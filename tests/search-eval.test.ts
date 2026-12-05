import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { Catalog } from "../src/core/catalog.ts";
import type { Config } from "../src/core/types.ts";

// Real-task evaluation set (docs/search.md): 30 real tasks, separate from the 8 smoke queries in
// search.test.ts. It uses the real library and is skipped when the library is
// absent. Expected sets are deliberately tolerant (any of a few plausible ids)
// because the library drifts and `rules` are user-maintained.
const CENTRAL = path.resolve(
  process.env.SKILL_ROUTER_REAL_LIBRARY?.trim() || "C:/Users/WJY/.skills-manager/skills",
);
const MATLAB_TARGET = path.resolve(
  "C:/Users/WJY/.matlab/agentic-toolkits/matlab/skills-catalog",
);

const libraryPresent = (() => {
  try {
    return fs.statSync(CENTRAL).isDirectory();
  } catch {
    return false;
  }
})();
const skip = libraryPresent ? false : `real skill library not found at ${CENTRAL}`;

const config: Config = {
  roots: [
    {
      path: CENTRAL,
      label: "central",
      followSymlinks: false,
      allowedSymlinkTargets: [],
    },
    {
      path: MATLAB_TARGET,
      label: "matlab",
      followSymlinks: false,
      allowedSymlinkTargets: [],
    },
  ],
  exclude: ["grill-with-docs", "handoff", "implement-spec", "to-tickets", "to-spec", "tdd", "grill-me", "wait-what", "prototype"],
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

const catalog = new Catalog(config);

const POSITIVES: Array<{ query: string; ids: string[] }> = [
  { query: "zotero 批量打标签", ids: ["zotero-suite"] },
  { query: "cuda ncu 性能瓶颈", ids: ["ncu-rep-analyzer", "cuda-optimizer", "cuda-debugger"] },
  { query: "matlab 并行 parfor", ids: ["matlab-diagnose-parfor"] },
  { query: "画流程图 mermaid", ids: ["markdown-mermaid-writing", "drawio-skill", "drawio", "scientific-diagram-skill"] },
  { query: "中文润色", ids: ["humanizer-zh", "nature-polishing"] },
  { query: "做 PPT 海报", ids: ["ppt-master", "pptx-posters"] },
  { query: "论文插图", ids: ["nature-figure", "scientific-visualization"] },
  { query: "MinerU 解析 PDF", ids: ["mineru-document-extractor"] },
  { query: "参考文献核验", ids: ["nature-ref-verifier", "nature-citation", "citation-management"] },
  { query: "MATLAB 数据导入分析", ids: ["matlab-analyze-data", "matlab-import-export-data"] },
  { query: "MATLAB 帮助文档 help", ids: ["matlab-write-help"] },
  { query: "专利交底书", ids: ["nature-paper-to-patent"] },
  { query: "学术海报 poster", ids: ["pptx-posters", "ppt-master", "scientific-slides"] },
  { query: "调试 MATLAB 代码", ids: ["matlab-debug-code"] },
  { query: "CUDA kernel 优化", ids: ["cuda-optimizer", "kernel-benchmarker", "cuda-code-generator"] },
  { query: "MATLAB 优化性能", ids: ["matlab-optimize-performance", "matlab-optimize-memory"] },
  { query: "创建技能", ids: ["writing-skills", "writing-for-agents"] },
  { query: "代码审查", ids: ["code-review", "requesting-code-review", "receiving-code-review"] },
  { query: "git worktree", ids: ["using-git-worktrees", "worktree-lanes"] },
  { query: "系统调试", ids: ["systematic-debugging", "diagnosing-bugs", "matlab-debug-code"] },
  { query: "点云配准", ids: ["matlab-register-point-clouds"] },
  { query: "图像增强", ids: ["matlab-enhance-camera-image", "matlab-process-images"] },
  { query: "天线设计", ids: ["matlab-design-antenna", "matlab-analyze-antenna-structures"] },
  { query: "PCB 滤波器设计", ids: ["matlab-design-pcb-filter", "matlab-design-pcb-passive", "matlab-optimize-pcb-design"] },
  { query: "Simulink 仿真模型", ids: ["matlab-cosimulate-sumo-simulink", "simbiology-simulate-model"] },
  { query: "科研示意图 schematic", ids: ["scientific-schematics", "scientific-diagram-skill", "scientific-visualization", "nature-figure"] },
  { query: "文献综述 literature review", ids: ["nature-citation", "zotero-suite", "nature-literature-pipeline", "research-writing"] },
  { query: "MATLAB 单元测试 matlab.unittest", ids: ["matlab-write-tests", "matlab-run-tests"] },
  { query: "写实现计划 spec requirements", ids: ["writing-plans", "implement"] },
  { query: "中文论文润色", ids: ["humanizer-zh", "nature-polishing", "nature-paper-trans"] },
];

const NEGATIVES = [
  "今天天气怎么样",
  "帮我订机票",
  "解释一下量子纠缠",
  "写一个快速排序",
  "React useEffect",
  "随便聊聊",
  "红烧肉做法",
  "股票行情",
  "周末去哪里玩",
  "健身房增肌训练",
];

test("positive evaluation set lands in the top 5", { skip }, async () => {
  for (const { query, ids } of POSITIVES) {
    const response = await catalog.search(query, { limit: 5 });
    const top = response.results.map((hit) => hit.id);
    assert.ok(
      top.some((id) => ids.includes(id)),
      `${JSON.stringify(query)}: expected one of ${ids.join(", ")}, got ${top.join(", ") || "(none)"}`,
    );
  }
});

test("negative evaluation set stays low-confidence", { skip }, async () => {
  for (const query of NEGATIVES) {
    const response = await catalog.search(query, { limit: 5 });
    const best = response.results[0];
    assert.ok(
      best === undefined || best.score < 4,
      `${JSON.stringify(query)} unexpectedly scored ${best?.id}:${best?.score}`,
    );
  }
});
