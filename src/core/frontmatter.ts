export interface FrontmatterIssue {
  code:
    | "frontmatter-missing"
    | "frontmatter-unterminated"
    | "frontmatter-too-large"
    | "duplicate-key"
    | "invalid-yaml"
    | "unexpected-indent";
  message: string;
  line?: number;
}

export interface FrontmatterResult {
  data: Record<string, unknown>;
  body: string;
  issues: FrontmatterIssue[];
}

interface Line {
  indent: number;
  text: string;
  line: number;
}

const TOP_KEY = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/;
const LIST_ITEM = /^-\s+(.*)$/;

function countIndent(raw: string, line: number, issues: FrontmatterIssue[]): number {
  let n = 0;
  for (const ch of raw) {
    if (ch === " ") n++;
    else if (ch === "\t") {
      n += 2;
      issues.push({ code: "invalid-yaml", message: "tab indentation is not supported", line });
    } else break;
  }
  return n;
}

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replaceAll("''", "'");
  }
  return v;
}

function stripInlineComment(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"') || v.startsWith("'") || v.startsWith("{") || v.startsWith("[")) return v;
  const idx = v.search(/\s#/);
  return (idx >= 0 ? v.slice(0, idx) : v).trim();
}

function scalar(raw: string, issues: FrontmatterIssue[], line: number): unknown {
  const v = stripInlineComment(raw);
  if (v === "") return "";
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  if ((v.startsWith("{") && v.endsWith("}")) || (v.startsWith("[") && v.endsWith("]"))) {
    try {
      return JSON.parse(v) as unknown;
    } catch {
      // YAML flow mappings are not always valid JSON (unquoted keys). They are
      // optional metadata here; keep the raw string instead of rejecting the skill.
      return v;
    }
  }
  return unquote(v);
}

function collectBlock(lines: Line[], start: number, parentIndent: number): { lines: string[]; next: number } {
  let i = start;
  const out: string[] = [];
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.text.trim() === "") {
      out.push("");
      i++;
      continue;
    }
    if (l.indent <= parentIndent) break;
    out.push(l.text);
    i++;
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return { lines: out, next: i };
}

function blockScalar(header: string, rawLines: string[]): string {
  const style = header.trim()[0];
  const nonEmpty = rawLines.filter((l) => l.trim() !== "");
  const minIndent = nonEmpty.length
    ? Math.min(...nonEmpty.map((l) => (l.match(/^ */) ?? [""])[0].length))
    : 0;
  const stripped = rawLines.map((l) => (l.trim() === "" ? "" : l.slice(minIndent)));
  if (style === "|") return stripped.join("\n").replace(/\n+$/, "");
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of stripped) {
    if (line === "") {
      if (current.length) {
        paragraphs.push(current.map((s) => s.trim()).join(" "));
        current = [];
      }
    } else current.push(line);
  }
  if (current.length) paragraphs.push(current.map((s) => s.trim()).join(" "));
  return paragraphs.join("\n").replace(/\n+$/, "");
}

function parseMap(lines: Line[], start: number, baseIndent: number, issues: FrontmatterIssue[]): { value: Record<string, unknown>; next: number } {
  const obj: Record<string, unknown> = Object.create(null);
  let i = start;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.text.trim() === "" || l.text.trim().startsWith("#")) {
      i++;
      continue;
    }
    if (l.indent < baseIndent) break;
    if (l.indent > baseIndent) {
      issues.push({ code: "unexpected-indent", message: "unexpected indentation", line: l.line });
      i++;
      continue;
    }
    const m = l.text.trim().match(TOP_KEY);
    if (!m) {
      issues.push({ code: "invalid-yaml", message: "expected key: value", line: l.line });
      i++;
      continue;
    }
    const key = m[1]!;
    const rest = m[2] ?? "";
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      issues.push({ code: "duplicate-key", message: `duplicate key: ${key}`, line: l.line });
      const skipped = collectBlock(lines, i + 1, l.indent);
      i = skipped.next;
      continue;
    }
    if (rest.trim().startsWith(">") || rest.trim().startsWith("|")) {
      const block = collectBlock(lines, i + 1, l.indent);
      obj[key] = blockScalar(rest, block.lines);
      i = block.next;
      continue;
    }
    if (rest.trim() === "") {
      const nextNonBlank = lines
        .slice(i + 1)
        .find((x) => x.text.trim() !== "" && !x.text.trim().startsWith("#"));
      if (!nextNonBlank) {
        obj[key] = {};
        i++;
        continue;
      }
      const first = nextNonBlank.text.trim();
      // YAML allows an indentless sequence directly under a key:
      //   envVars:
      //   - name: ...
      if (first.startsWith("- ") && nextNonBlank.indent >= l.indent) {
        const listRes = parseList(lines, i + 1, nextNonBlank.indent, issues);
        obj[key] = listRes.value;
        i = listRes.next;
        continue;
      }
      if (nextNonBlank.indent <= l.indent) {
        obj[key] = {};
        i++;
        continue;
      }
      const child = parseMap(lines, i + 1, nextNonBlank.indent, issues);
      obj[key] = child.value;
      i = child.next;
      continue;
    }
    obj[key] = scalar(rest, issues, l.line);
    i++;
  }
  return { value: obj, next: i };
}

function parseList(lines: Line[], start: number, baseIndent: number, issues: FrontmatterIssue[]): { value: unknown[]; next: number } {
  const arr: unknown[] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.text.trim() === "" || l.text.trim().startsWith("#")) {
      i++;
      continue;
    }
    if (l.indent < baseIndent) break;
    if (l.indent > baseIndent) {
      issues.push({ code: "unexpected-indent", message: "unexpected indentation in list", line: l.line });
      i++;
      continue;
    }
    const m = l.text.trim().match(LIST_ITEM);
    if (!m) break;
    const itemText = (m[1] ?? "").trim();
    const kv = itemText.match(TOP_KEY);
    if (!kv) {
      arr.push(scalar(itemText, issues, l.line));
      i++;
      continue;
    }
    const item: Record<string, unknown> = Object.create(null);
    item[kv[1]!] = scalar(kv[2] ?? "", issues, l.line);
    i++;
    const childIndent = lines
      .slice(i)
      .find((x) => x.text.trim() !== "" && !x.text.trim().startsWith("#"))?.indent ?? -1;
    if (childIndent > baseIndent) {
      const child = parseMap(lines, i, childIndent, issues);
      Object.assign(item, child.value);
      i = child.next;
    }
    arr.push(item);
  }
  return { value: arr, next: i };
}

export function parseFrontmatter(
  text: string,
  options: { maxBytes?: number } = {},
): FrontmatterResult {
  const issues: FrontmatterIssue[] = [];
  const maxBytes = options.maxBytes ?? 8192;
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const match = source.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) {
    if (/^---[ \t]*\r?\n/.test(source)) {
      if (Buffer.byteLength(source, "utf8") >= maxBytes) {
        issues.push({
          code: "frontmatter-too-large",
          message: `frontmatter exceeds ${maxBytes} bytes (no closing delimiter within the read limit)`,
        });
      } else {
        issues.push({ code: "frontmatter-unterminated", message: "frontmatter has no closing delimiter" });
      }
    } else {
      issues.push({ code: "frontmatter-missing", message: "file does not start with frontmatter" });
    }
    return { data: {}, body: source, issues };
  }
  if (Buffer.byteLength(match[0], "utf8") > maxBytes) {
    issues.push({
      code: "frontmatter-too-large",
      message: `frontmatter exceeds ${maxBytes} bytes`,
    });
    return { data: {}, body: source.slice(match[0].length), issues };
  }

  const raw = match[1] ?? "";
  const rawLines = raw.split(/\r?\n/);
  const lines: Line[] = rawLines.map((t, idx) => ({
    indent: countIndent(t, idx + 2, issues),
    text: t,
    line: idx + 2,
  }));
  const parsed = parseMap(lines, 0, 0, issues);
  return { data: parsed.value, body: source.slice(match[0].length), issues };
}
