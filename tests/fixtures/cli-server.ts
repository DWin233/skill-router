import { runCliSafe } from "../../src/adapters/cli.ts";
import type { Catalog } from "../../src/core/catalog.ts";
import type { Config, RootConfig } from "../../src/core/types.ts";

const defaultRoots: RootConfig[] = [
  { path: process.cwd(), label: "central", followSymlinks: true, allowedSymlinkTargets: [] },
];

/** Tests opt into custom roots via a JSON env var; the default stays unchanged. */
function rootsFromEnv(): RootConfig[] | undefined {
  const raw = process.env.CLI_FIXTURE_ROOTS;
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.map((entry) => {
      const value = entry as Record<string, unknown>;
      return {
        path: String(value.path),
        label: String(value.label ?? "central"),
        followSymlinks: value.followSymlinks !== false,
        allowedSymlinkTargets: Array.isArray(value.allowedSymlinkTargets)
          ? value.allowedSymlinkTargets.map(String)
          : [],
      };
    });
  } catch {
    return undefined;
  }
}

const fake = {
  async search(query: unknown, options?: { limit?: number; root?: string }) {
    if (typeof query !== "string" || query.startsWith("-")) {
      throw new Error(`unexpected query: ${String(query)}`);
    }
    if (options?.limit !== undefined && options.limit !== 5) {
      throw new Error(`unexpected limit: ${options.limit}`);
    }
    if (options?.root !== undefined && options.root !== "central") {
      throw new Error(`unexpected root: ${options.root}`);
    }
    return {
      totalIndexed: 1,
      returned: 1,
      results: [
        {
          id: "demo",
          name: "demo",
          summary: "demo summary",
          path: "C:/skills/demo/SKILL.md",
          domain: "general",
          sizeBytes: 10,
          score: 5,
        },
      ],
    };
  },
  async locate() {
    return {
      id: "demo",
      name: "demo",
      description: "demo description",
      path: "C:/skills/demo/SKILL.md",
      baseDir: "C:/skills/demo",
      sizeBytes: 10,
      topLevelDirs: ["references"],
      domain: "general",
      root: "central",
    };
  },
  async hint(text: string) {
    if (typeof text !== "string") throw new Error("hint text must be a string");
    if (text.includes("no-hit")) return [];
    return [
      {
        id: "demo",
        name: "demo",
        summary: "demo summary",
        path: "C:/skills/demo/SKILL.md",
        domain: "general",
        sizeBytes: 10,
        score: 5,
        coverage: 1,
      },
    ];
  },
  async status() {
    return {
      entries: 1,
      scanned: 1,
      indexed: 1,
      excluded: 0,
      symlinks: 0,
      broken: 0,
      conflicts: [],
      diagnostics: [],
      indexMs: 0,
    };
  },
  async list(options?: { root?: string; domain?: string; includeExcluded?: boolean }) {
    if (options?.root !== undefined && options.root !== "central") {
      return { total: 2, returned: 0, skills: [] };
    }
    if (options?.domain !== undefined && options.domain !== "general") {
      return { total: 2, returned: 0, skills: [] };
    }
    const skills = [
      {
        id: "demo",
        root: "central",
        domain: "general",
        path: "C:/skills/demo/SKILL.md",
        excluded: false,
      },
    ];
    if (options?.includeExcluded) {
      skills.push({
        id: "hidden",
        root: "central",
        domain: "general",
        path: "C:/skills/hidden/SKILL.md",
        excluded: true,
      });
    }
    return { total: options?.includeExcluded ? 2 : 1, returned: skills.length, skills };
  },
  async refresh() {
    return { indexed: 1, diagnostics: [] };
  },
} as unknown as Catalog;

const config: Config = {
  roots: rootsFromEnv() ?? defaultRoots,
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

process.exitCode = await runCliSafe(process.argv.slice(2), fake, config);
