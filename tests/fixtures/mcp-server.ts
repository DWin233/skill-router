import { setTimeout as delay } from "node:timers/promises";
import { runMcp } from "../../src/adapters/mcp.ts";
import { CatalogError } from "../../src/core/catalog.ts";
import type { Catalog } from "../../src/core/catalog.ts";

let active = 0;
let peak = 0;

const REALISTIC =
  "Use this skill when the task needs a specialized local workflow: gather inputs, inspect the references, run the documented commands, and report the result with the paths that were read. Do not load unrelated skills.";

function hit(index: number, description: string) {
  const id = `skill-${String(index).padStart(2, "0")}`;
  return {
    id,
    name: `Skill ${index}`,
    description,
    path: `C:/skills/${id}/SKILL.md`,
    domain: index % 3 === 0 ? "general" : "matlab",
    sizeBytes: 1000 + index,
    score: 10 - index / 10,
  };
}

function descriptionOf(chars: number): string {
  return REALISTIC.repeat(Math.ceil(chars / REALISTIC.length)).slice(0, chars);
}

function results(count: number, chars: number) {
  return Array.from({ length: count }, (_, i) => hit(i, descriptionOf(chars)));
}

const fake = {
  async search(query: string) {
    active++;
    peak = Math.max(peak, active);
    try {
      if (query === "slow") {
        await delay(20);
      } else {
        await delay(1);
      }
      if (query === "explode") {
        // Deliberately not an Error instance: the adapter must convert this to
        // an INTERNAL_ERROR tool result instead of crashing.
        throw { code: "KABOOM" };
      }
      if (query === "circular") {
        const circular: Record<string, unknown> = { totalIndexed: 1, returned: 1 };
        circular.self = circular;
        return circular;
      }
      if (query === "stats") {
        return { totalIndexed: peak, returned: 1, results: [hit(0, `peak:${peak}`)] };
      }
      if (query === "empty") return { totalIndexed: 1, returned: 0, results: [] };
      if (query === "big") return { totalIndexed: 1, returned: 1, results: [hit(0, "x".repeat(12000))] };
      if (query === "five") return { totalIndexed: 5, returned: 5, results: results(5, 240) };
      if (query === "fifteen") return { totalIndexed: 15, returned: 15, results: results(15, 130) };
      return {
        totalIndexed: 1,
        returned: 1,
        results: [
          {
            id: "demo",
            name: "demo",
            description: "demo summary",
            path: "C:/skills/demo/SKILL.md",
            domain: "general",
            sizeBytes: 10,
            score: 5,
          },
        ],
      };
    } finally {
      active--;
    }
  },
  async locate(id: string) {
    if (id !== "demo") throw new CatalogError("SKILL_NOT_FOUND", `skill not found: ${id}`);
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
  async hint() {
    return [];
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
  async refresh() {
    return { indexed: 1, diagnostics: [] };
  },
} as unknown as Catalog;

await runMcp(fake);
