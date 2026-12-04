import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter } from "../src/core/frontmatter.ts";

test("parses simple frontmatter and preserves body", () => {
  const text = "---\nname: demo\ndescription: hello\n---\n\n# Body\n";
  const r = parseFrontmatter(text);
  assert.equal(r.data.name, "demo");
  assert.equal(r.data.description, "hello");
  assert.equal(r.body, "\n# Body\n");
  assert.deepEqual(r.issues, []);
});

test("parses folded and literal block scalars", () => {
  const text = [
    "---",
    "description: >",
    "  line one",
    "  line two",
    "",
    "  paragraph two",
    "notes: |",
    "  alpha",
    "  beta",
    "stripped: >-",
    "  tail",
    "---",
    "body",
  ].join("\n");
  const r = parseFrontmatter(text);
  assert.equal(r.data.description, "line one line two\nparagraph two");
  assert.equal(r.data.notes, "alpha\nbeta");
  assert.equal(r.data.stripped, "tail");
});

test("parses nested metadata map and version", () => {
  const text = [
    "---",
    "name: citation-management",
    "metadata:",
    "  version: \"2.3\"",
    "  openclaw:",
    "    envVars:",
    "      - name: NCBI_EMAIL",
    "        required: false",
    "---",
    "body",
  ].join("\n");
  const r = parseFrontmatter(text);
  const meta = r.data.metadata as Record<string, unknown>;
  assert.equal(meta.version, "2.3");
  assert.ok(meta.openclaw);
});

test("parses inline JSON metadata", () => {
  const text = '---\nname: MinerU\nmetadata: {"openclaw":{"emoji":"x"}}\n---\nbody\n';
  const r = parseFrontmatter(text);
  const meta = r.data.metadata as Record<string, unknown>;
  assert.equal(meta.openclaw instanceof Object, true);
  assert.equal((meta.openclaw as Record<string, unknown>).emoji, "x");
});

test("handles BOM and CRLF", () => {
  const text = "\uFEFF---\r\nname: demo\r\ndescription: y\r\n---\r\nbody\r\n";
  const r = parseFrontmatter(text);
  assert.equal(r.data.name, "demo");
  assert.equal(r.data.description, "y");
  assert.equal(r.body, "body\r\n");
});

test("first duplicate key wins and reports an issue", () => {
  const text = "---\nname: first\nname: second\n---\nbody";
  const r = parseFrontmatter(text);
  assert.equal(r.data.name, "first");
  assert.equal(r.issues.some((i) => i.code === "duplicate-key"), true);
});

test("unterminated frontmatter is reported and body is the whole text", () => {
  const text = "---\nname: demo\nbody";
  const r = parseFrontmatter(text);
  assert.deepEqual(r.data, {});
  assert.equal(r.body, text);
  assert.equal(r.issues.some((i) => i.code === "frontmatter-unterminated"), true);
});

test("rejects frontmatter over the byte limit", () => {
  const text = `---\nname: ${"x".repeat(100)}\n---\nbody`;
  const r = parseFrontmatter(text, { maxBytes: 20 });
  assert.equal(r.issues.some((i) => i.code === "frontmatter-too-large"), true);
});

test("parses boolean disable-model-invocation", () => {
  const text = "---\nname: demo\ndisable-model-invocation: true\n---\nbody";
  const r = parseFrontmatter(text);
  assert.equal(r.data["disable-model-invocation"], true);
});

test("does not strip hash characters inside block scalars", () => {
  const text = "---\ndescription: |\n  line # not a comment\n---\nbody";
  const r = parseFrontmatter(text);
  assert.equal(r.data.description, "line # not a comment");
});

test("keeps hash characters in quoted scalars", () => {
  const text = '---\ndescription: "hello # world"\n---\nbody';
  const r = parseFrontmatter(text);
  assert.equal(r.data.description, "hello # world");
});

test("does not parse a URL list item as a key:value mapping", () => {
  const text = [
    "---",
    "metadata:",
    "  links:",
    "    - https://example.com/path?q=1",
    "---",
    "body",
  ].join("\n");
  const r = parseFrontmatter(text);
  assert.equal(r.issues.some((i) => i.code === "invalid-yaml"), false);
  const metadata = r.data.metadata as Record<string, unknown>;
  const links = metadata.links as unknown[];
  assert.equal(links[0], "https://example.com/path?q=1");
});

test("skips comments when finding a nested map", () => {
  const text = ["---", "metadata:", "  # a comment", '  version: "1.2"', "---", "body"].join("\n");
  const r = parseFrontmatter(text);
  const metadata = r.data.metadata as Record<string, unknown>;
  assert.equal(metadata.version, "1.2");
  assert.equal(r.issues.some((i) => i.code === "unexpected-indent"), false);
});

test("reports too-large when the closing delimiter is beyond the read limit", () => {
  const text = `---\nname: demo\n${"y".repeat(100)}`;
  const r = parseFrontmatter(text, { maxBytes: 20 });
  assert.equal(r.issues.some((i) => i.code === "frontmatter-too-large"), true);
});

test("rejects keys without a space after the colon", () => {
  const r = parseFrontmatter("---\nname:demo\n---\nbody");
  assert.equal(r.issues.some((i) => i.code === "invalid-yaml"), true);
});

test("does not allow a __proto__ key to pollute the object prototype", () => {
  const r = parseFrontmatter("---\n__proto__: polluted\nname: demo\n---\nbody");
  assert.equal(Object.getPrototypeOf(r.data), null);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(r.data.name, "demo");
});
