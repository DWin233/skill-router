import groups from "../../data/aliases.default.json" with { type: "json" };
import { fold } from "./text.ts";

export interface ConceptMatcher {
  /** Aliases for the concept group containing `term`, or `[term]` when unknown. */
  expand(term: string): string[];
  /** Concept group keys (first alias of each matched group), deduplicated. */
  match(text: string): string[];
}

const DEFAULT_GROUPS: string[][] = (groups as string[][]).map((row) => row.map((value) => String(value)));
const WORD = /[\p{L}\p{M}\p{N}]/u;
const HAN = /[\p{Script=Han}\u3400-\u9fff]/u;

interface Group {
  key: string;
  aliases: string[];
}

function normalizeGroups(raw: string[][]): Group[] {
  const result: Group[] = [];
  for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const aliases: string[] = [];
    const seen = new Set<string>();
    for (const value of row) {
      const alias = fold(String(value)).trim();
      if (!alias || seen.has(alias)) continue;
      seen.add(alias);
      aliases.push(alias);
    }
    if (!aliases.length) continue;
    result.push({ key: aliases[0] ?? "", aliases });
  }
  return result;
}

function containsAlias(text: string, alias: string): boolean {
  if (!alias) return false;
  const asian = HAN.test(alias);
  let from = 0;
  while (from <= text.length - alias.length) {
    const at = text.indexOf(alias, from);
    if (at === -1) return false;
    if (asian) return true;
    const before = at > 0 ? (text.at(at - 1) ?? "") : "";
    const after = at + alias.length < text.length ? (text.at(at + alias.length) ?? "") : "";
    if (!WORD.test(before) && !WORD.test(after)) return true;
    from = at + 1;
  }
  return false;
}

export function createConceptMatcher(rawGroups: string[][]): ConceptMatcher {
  const groups = normalizeGroups(rawGroups);
  const byAlias = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const alias of group.aliases) {
      if (!byAlias.has(alias)) byAlias.set(alias, index);
    }
  });

  function match(text: string): string[] {
    const source = fold(text);
    if (!source) return [];
    const found: string[] = [];
    for (const group of groups) {
      if (group.aliases.some((alias) => containsAlias(source, alias))) found.push(group.key);
    }
    return found;
  }

  function expand(term: string): string[] {
    const folded = fold(term).trim();
    if (!folded) return [];
    const direct = byAlias.get(folded);
    if (direct !== undefined) return groups[direct]?.aliases.slice() ?? [folded];

    const keys = match(folded);
    if (!keys.length) return [folded];

    const out = new Set<string>([folded]);
    for (const key of keys) {
      const index = byAlias.get(key);
      if (index === undefined) continue;
      for (const alias of groups[index]?.aliases ?? []) out.add(alias);
    }
    return [...out];
  }

  return { expand, match };
}

/** Concept groups loaded from data/aliases.default.json; each call returns a copy. */
export function defaultConceptGroups(): string[][] {
  return DEFAULT_GROUPS.map((row) => [...row]);
}
