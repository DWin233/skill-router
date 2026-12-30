import type { ConceptMatcher } from "./concepts.ts";

const STOP_WORDS = new Set(
  (
    // English function words. Kept deliberately small: domain nouns survive.
    "a an and are as at be by can do for from has have how i in is it its of on or our please " +
    "some that the their this to use using want what when where which with would you your " +
    "perform full complete not no any only must never does out after before still without same " +
    "other both each every about over under between through should could will might just also " +
    "then than into onto upon may more most very here there these those such own too now why " +
    "who whom whose been being was were had did done " +
    // Chinese function words. Domain words such as 论文/插图/性能/中文 are intentionally absent.
    "的 了 和 与 或 在 是 我 你 他 她 它 们 请 帮 帮忙 做 用 要 想 需要 可以 如何 怎么 怎样 " +
    "什么 哪些 这个 那个 这些 那些 一个 一些 以及 还有 就 也 都 很 把 被 给 对 从 到 为 " +
    "吗 呢 吧 啊 呀 嘛 哦 嗯 一下 进行 使用 通过 关于 对于"
  )
    .split(/\s+/)
    .filter(Boolean),
);

const TOKEN_RE = /[\p{L}\p{M}\p{N}]+/gu;
const HAN = /[\p{Script=Han}\u3400-\u9fff]/u;
const MAX_TOKENS = 150;

/** NFKC + lowercase + Latin accent removal. Chinese characters are untouched. */
export function fold(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/ı/g, "i")
    .replace(/đ/g, "d")
    .replace(/ё/g, "е")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC");
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }>;
}

let zhSegmenter: SegmenterLike | null | undefined;

function getZhSegmenter(): SegmenterLike | null {
  if (zhSegmenter !== undefined) return zhSegmenter;
  try {
    const ctor = (
      Intl as unknown as {
        Segmenter?: new (
          locales?: string | string[],
          options?: { granularity?: "grapheme" | "word" | "sentence" },
        ) => SegmenterLike;
      }
    ).Segmenter;
    zhSegmenter = typeof ctor === "function" ? new ctor("zh", { granularity: "word" }) : null;
  } catch {
    zhSegmenter = null;
  }
  return zhSegmenter;
}

function isSingleHan(token: string): boolean {
  return token.length > 0 && HAN.test(token) && [...token].length === 1;
}

function pushToken(out: string[], token: string): void {
  if (!token) return;
  if (token.length > 1 || HAN.test(token)) out.push(token);
}

export function tokenize(
  text: string,
  opts: { maxTokens?: number; keepStop?: boolean } = {},
): string[] {
  const keepStop = opts.keepStop === true;
  const maxTokens = Math.max(1, Math.floor(opts.maxTokens ?? MAX_TOKENS));

  // Split camelCase before folding so "MinerUPdf" becomes mineru/pdf, not one blob.
  const pre = String(text ?? "")
    .replace(/([\p{Ll}\p{N}]\p{M}*)(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+\p{M}*)(\p{Lu}\p{Ll})/gu, "$1 $2");
  const source = fold(pre);
  if (!source) return [];

  const out: string[] = [];

  if (HAN.test(source)) {
    const segmenter = getZhSegmenter();
    if (segmenter) {
      const words: string[] = [];
      for (const entry of segmenter.segment(source)) {
        if (entry.isWordLike === false) continue;
        for (const match of entry.segment.matchAll(TOKEN_RE)) words.push(match[0]);
      }
      for (let i = 0; i < words.length; i++) {
        const word = words[i] ?? "";
        pushToken(out, word);
        // Intl.Segmenter splits some valid compound words into single Han
        // characters (e.g. 润色 -> 润/色). Re-join adjacent single Han chars.
        const next = words[i + 1];
        if (next && isSingleHan(word) && isSingleHan(next)) pushToken(out, `${word}${next}`);
      }
    } else {
      for (const match of source.matchAll(TOKEN_RE)) {
        const run = match[0];
        const chars = [...run];
        if (HAN.test(run) && chars.length > 2) {
          for (let i = 0; i < chars.length - 1; i++) pushToken(out, `${chars[i]}${chars[i + 1]}`);
        } else {
          pushToken(out, run);
        }
      }
    }
  } else {
    for (const match of source.matchAll(TOKEN_RE)) pushToken(out, match[0]);
  }

  const filtered = keepStop ? out : out.filter((token) => !STOP_WORDS.has(token));
  return filtered.slice(0, maxTokens);
}

export interface ParsedQuery {
  positive: string[];
  negative: string[];
  phrases: string[];
  explicitId?: string;
  raw: string;
}

const MAX_POSITIVE_TERMS = 32;
const MAX_NEGATIVE_TERMS = 12;
const MAX_PHRASES = 6;
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function parseQuery(q: string, matcher?: ConceptMatcher): ParsedQuery {
  const raw = typeof q === "string" ? q : String(q ?? "");
  const positiveParts: string[] = [];
  const negativeParts: string[] = [];
  const phrases: string[] = [];
  let explicitId: string | undefined;

  const re = /(-?)"([^"]*)"|(-?)'([^']*)'|(\S+)/g;
  for (const match of raw.matchAll(re)) {
    const doubleQuoted = match[2] !== undefined;
    const singleQuoted = match[4] !== undefined;
    const quoted = doubleQuoted || singleQuoted;
    let text = (doubleQuoted ? match[2] : singleQuoted ? match[4] : match[5]) ?? "";
    let negative = (match[1] ?? match[3] ?? "") === "-";

    if (!quoted) {
      if (text === "*") continue;
      if (text === "-") continue;
      if (text.startsWith("-") && text.length > 1) {
        negative = true;
        text = text.slice(1);
      }
    }
    if (!text) continue;

    if (!negative && !quoted && text.startsWith("@")) {
      const id = fold(text.slice(1)).replace(/^[^a-z0-9]+/, "").replace(/[^a-z0-9-]+$/, "");
      if (ID_RE.test(id)) {
        explicitId = id;
        continue;
      }
    }

    if (negative) {
      negativeParts.push(text);
      continue;
    }
    if (quoted) phrases.push(fold(text).trim());
    positiveParts.push(text);
  }

  const positiveText = positiveParts.join(" ");
  const basePositive = tokenize(positiveText);
  let positive = basePositive;

  if (matcher) {
    const expanded = new Set<string>(basePositive);
    for (const token of basePositive) {
      for (const alias of matcher.expand(token)) {
        for (const term of tokenize(alias)) expanded.add(term);
      }
    }
    for (const key of matcher.match(positiveText)) {
      for (const alias of matcher.expand(key)) {
        for (const term of tokenize(alias)) expanded.add(term);
      }
    }
    positive = [...expanded];
  }

  const negative = tokenize(negativeParts.join(" "));

  return {
    positive: positive.slice(0, MAX_POSITIVE_TERMS),
    negative: negative.slice(0, MAX_NEGATIVE_TERMS),
    phrases: phrases.filter(Boolean).slice(0, MAX_PHRASES),
    ...(explicitId === undefined ? {} : { explicitId }),
    raw,
  };
}

interface Sentence {
  text: string;
  start: number;
  end: number;
}

function splitSentences(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    let boundary = "。！？!?;".includes(ch);
    if (!boundary && ch === ".") {
      const next = text[i + 1];
      boundary = next === undefined || next === " ";
    }
    if (!boundary) continue;

    let end = i + 1;
    while (end < text.length && text[end] === " ") end++;
    const value = text.slice(start, end).trim();
    if (value) sentences.push({ text: value, start, end });
    start = end;
    i = end - 1;
  }
  if (start < text.length) {
    const value = text.slice(start).trim();
    if (value) sentences.push({ text: value, start, end: text.length });
  }
  return sentences;
}

function clip(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function isValuable(text: string): boolean {
  if (HAN.test(text)) return true;
  return (
    /\b(?:do not|don'?t|never|avoid|not for|not intended)\b/i.test(text) ||
    /不要|反触发|不适用|禁止|不可|勿/.test(text)
  );
}

/** Normalize a full frontmatter description: collapse whitespace, trim. */
export function normalizeDescription(description: string): string {
  return String(description ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sentence-boundary summary. If a Chinese fragment or an anti-trigger sentence
 * appears after the leading sentences, one such fragment is spliced in, and the
 * result never exceeds maxChars.
 */
export function summarize(description: string, maxChars: number): string {
  const max = Math.max(0, Math.floor(maxChars));
  if (max === 0) return "";
  const clean = normalizeDescription(description);
  if (!clean) return "";
  if (clean.length <= max) return clean;

  const sentences = splitSentences(clean);
  let out = "";
  let last = -1;
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (!sentence) break;
    const addition = out ? ` ${sentence.text}` : sentence.text;
    if (out.length + addition.length > max) break;
    out += addition;
    last = i;
  }

  if (!out) return clip(clean, max);

  for (let i = last + 1; i < sentences.length; i++) {
    const sentence = sentences[i];
    if (!sentence || !isValuable(sentence.text)) continue;
    const separator = " …";
    const room = max - out.length - separator.length;
    if (room < 4) break;
    const fragment = clip(sentence.text, room);
    if (!fragment) break;
    out = `${out}${separator}${fragment}`;
    break;
  }

  return out.length > max ? clip(out, max) : out;
}
