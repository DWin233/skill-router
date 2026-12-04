import { createConceptMatcher, defaultConceptGroups, type ConceptMatcher } from "./concepts.ts";
import { fold, parseQuery, tokenize } from "./text.ts";

export interface RankDoc {
  id: string;
  name: string;
  description: string;
  keywords?: string[];
  triggers?: string[];
  aliases?: string[];
  tags?: string[];
  derivedKeywords?: string[];
  derivedAliases?: string[];
}

const FIELD_LIST = [
  "id",
  "name",
  "keywords",
  "triggers",
  "aliases",
  "tags",
  "description",
  "derivedKeywords",
  "derivedAliases",
] as const;

type Field = (typeof FIELD_LIST)[number];

const BASE_WEIGHTS: Record<Field, number> = {
  id: 7,
  name: 6,
  keywords: 5,
  triggers: 5,
  aliases: 4,
  tags: 3,
  description: 1.8,
  // Derived from keywords/aliases per PLAN §5.1.
  derivedKeywords: 3,
  derivedAliases: 2.2,
};

const CONCEPT_PREFIX = "~";
const DEFAULT_MIN_SCORE = 1.5;
const DEFAULT_MAX_DESCRIPTION_CHARS = 2400;
const FIELD_TOKEN_LIMIT = 150;

interface FieldStats {
  tf: Map<string, number>;
  len: number;
}

interface RankEntry {
  doc: RankDoc;
  strengths: Map<string, { score: number; name: boolean }>;
  text: string;
}

interface RankIndexInternal {
  entries: RankEntry[];
  postings: Map<string, number[]>;
  byId: Map<string, number>;
  matcher: ConceptMatcher;
  minScore: number;
}

/** Opaque search index. Construct with createSearchIndex. */
export type RankIndex = RankIndexInternal;

function fieldValue(doc: RankDoc, field: Field, maxDescriptionChars: number): string {
  if (field === "id") return doc.id ?? "";
  if (field === "name") return doc.name ?? "";
  if (field === "description") return (doc.description ?? "").slice(0, maxDescriptionChars);
  const values = (doc as unknown as Record<string, unknown>)[field];
  if (!Array.isArray(values)) return "";
  return values.map((value) => String(value)).join(" ");
}

export function createSearchIndex(
  docs: RankDoc[],
  options: { minScore?: number; maxDescriptionChars?: number; matcher?: ConceptMatcher } = {},
): RankIndex {
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const maxDescriptionChars = Math.max(
    0,
    Math.floor(options.maxDescriptionChars ?? DEFAULT_MAX_DESCRIPTION_CHARS),
  );
  const matcher = options.matcher ?? createConceptMatcher(defaultConceptGroups());

  const rawEntries: Array<{ doc: RankDoc; stats: Record<Field, FieldStats>; text: string }> = [];
  const postings = new Map<string, number[]>();
  const byId = new Map<string, number>();
  const df = new Map<string, number>();
  const sumLength = {} as Record<Field, number>;
  const nonEmpty = {} as Record<Field, number>;
  for (const field of FIELD_LIST) {
    sumLength[field] = 0;
    nonEmpty[field] = 0;
  }

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    if (!doc) continue;
    byId.set(fold(doc.id), i);

    const stats = {} as Record<Field, FieldStats>;
    const bag = new Set<string>();
    const textParts: string[] = [];

    for (const field of FIELD_LIST) {
      const input = fieldValue(doc, field, maxDescriptionChars);
      textParts.push(input);

      const terms = tokenizeField(input);
      const counts = new Map<string, number>();
      for (const term of terms) counts.set(term, Math.min(3, (counts.get(term) ?? 0) + 1));

      // Concept tokens bridge Chinese/English vocabulary without indexing every alias.
      const keys = matcher.match(input);
      for (const key of keys) {
        const token = `${CONCEPT_PREFIX}${key}`;
        if (!counts.has(token)) counts.set(token, 1);
      }

      const len = terms.length + keys.length;
      stats[field] = { tf: counts, len };
      if (counts.size > 0) {
        sumLength[field] += len;
        nonEmpty[field] += 1;
      }
      for (const term of counts.keys()) bag.add(term);
    }

    for (const term of bag) {
      let list = postings.get(term);
      if (!list) {
        list = [];
        postings.set(term, list);
      }
      list.push(i);
      df.set(term, (df.get(term) ?? 0) + 1);
    }

    rawEntries.push({ doc, stats, text: fold(textParts.join(" ")) });
  }

  const n = Math.max(1, rawEntries.length);
  const idf = new Map<string, number>();
  for (const [token, count] of df) {
    const value = Math.log(1 + (n - count + 0.5) / (count + 0.5));
    idf.set(token, Math.max(0.25, Math.min(4, value)));
  }

  const avg = {} as Record<Field, number>;
  for (const field of FIELD_LIST) {
    avg[field] = Math.max(1, sumLength[field] / Math.max(1, nonEmpty[field]));
  }

  const entries: RankEntry[] = rawEntries.map(({ doc, stats, text }) => {
    // PLAN §5.1: only keywords disable the description boost. Auto-filled
    // triggers/tags/derived fields must not turn every skill into explicit meta.
    const hasKeywords = stats.keywords.tf.size > 0;
    const strengths = new Map<string, { score: number; name: boolean }>();

    for (const field of FIELD_LIST) {
      const weight =
        field === "description" && !hasKeywords
          ? BASE_WEIGHTS.description * 2.5
          : BASE_WEIGHTS[field];
      if (weight <= 0) continue;

      const { tf, len } = stats[field];
      if (tf.size === 0) continue;

      const denomBase = 1.2 * (0.25 + (0.75 * len) / (avg[field] ?? 1));
      const nameField = field === "name";

      for (const [token, freq] of tf) {
        const value = weight * (freq / (freq + denomBase)) * (idf.get(token) ?? 1);
        const existing = strengths.get(token);
        if (existing) {
          existing.score += value;
          if (nameField) existing.name = true;
        } else {
          strengths.set(token, { score: value, name: nameField });
        }
      }
    }

    return { doc, strengths, text };
  });

  return { entries, postings, byId, matcher, minScore };
}

function tokenizeField(value: string): string[] {
  if (!value) return [];
  return tokenize(value, { maxTokens: FIELD_TOKEN_LIMIT });
}

export function searchIndex(
  index: RankIndex,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): Array<{ id: string; score: number; coverage: number }> {
  const rawQuery = typeof query === "string" ? query : String(query ?? "");
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed === "*") return [];

  const parsed = parseQuery(rawQuery);
  const terms = [...parsed.positive];
  // Match concepts against the raw query as well: tokenization splits a
  // contiguous Chinese phrase like 图像增强 into 图像 + 增强, losing the alias.
  for (const key of index.matcher.match(trimmed)) {
    const token = `${CONCEPT_PREFIX}${key}`;
    if (!terms.includes(token)) terms.push(token);
  }

  const negatives = new Set(parsed.negative);
  for (const key of index.matcher.match(parsed.negative.join(" "))) {
    negatives.add(`${CONCEPT_PREFIX}${key}`);
  }

  const candidates = new Set<number>();
  for (const term of terms) {
    for (const id of index.postings.get(term) ?? []) candidates.add(id);
  }

  const explicitId = parsed.explicitId;
  if (explicitId !== undefined) {
    const id = index.byId.get(fold(explicitId));
    if (id !== undefined) candidates.add(id);
  }

  const threshold = opts.minScore ?? index.minScore;
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 5)));
  const normalizedQuery = fold(trimmed);
  const termCount = terms.length;
  const results: Array<{ id: string; score: number; coverage: number }> = [];

  for (const docIndex of candidates) {
    const entry = index.entries[docIndex];
    if (!entry) continue;

    let blocked = false;
    for (const term of negatives) {
      if (entry.strengths.has(term)) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;

    const exactId = explicitId !== undefined && fold(entry.doc.id) === fold(explicitId);

    let value = 0;
    let hits = 0;
    let nameHits = 0;
    for (const term of terms) {
      const strength = entry.strengths.get(term);
      if (!strength || strength.score <= 0) continue;
      hits += 1;
      value += strength.score;
      if (strength.name) nameHits += 1;
    }

    if (hits === 0 && !exactId) continue;

    const coverage = termCount > 0 ? hits / termCount : exactId ? 1 : 0;
    value *= Math.pow(coverage, 1.3);

    // Bonuses are added after coverage scaling so an exact-id-only query survives.
    if (exactId) value += 40;
    for (const phrase of parsed.phrases) {
      if (entry.text.includes(phrase)) value += 4;
    }
    if (normalizedQuery === fold(entry.doc.id)) value += 30;
    value += Math.min(nameHits, 3) * 0.45;

    if (!exactId && value < threshold) continue;
    results.push({ id: entry.doc.id, score: Number(value.toFixed(4)), coverage });
  }

  results.sort((a, b) => b.score - a.score || b.coverage - a.coverage || a.id.localeCompare(b.id));
  return results.slice(0, limit);
}
