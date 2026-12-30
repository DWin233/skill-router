import { test } from "node:test";
import assert from "node:assert/strict";
import { CatalogError } from "../src/core/catalog.ts";
import type { SearchOptions, SearchResponse, SkillLocation } from "../src/core/types.ts";
import {
  HINT_PREFIX,
  LOCATE_INPUT_SCHEMA,
  LOCATE_TOOL,
  MAX_ID_CHARS,
  MAX_QUERY_CHARS,
  SEARCH_INPUT_SCHEMA,
  SEARCH_TOOL,
  executeLocate,
  executeSearch,
  formatHintLine,
  parseLocateInput,
  parseSearchInput,
} from "../src/toolset.ts";

function expectCatalogError(fn: () => unknown, code: "INVALID_QUERY" | "INVALID_ID", message: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof CatalogError, `expected CatalogError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.message, message);
    return true;
  });
}

const ASTRAL = "\u{1F600}";
const astral = (count: number): string => ASTRAL.repeat(count);

test("search contract exposes the documented tool definition", () => {
  assert.equal(SEARCH_TOOL.name, "search_skills");
  assert.equal(
    SEARCH_TOOL.description,
    "Search local skills only when needed. Returns id, description, path, domain, size; read natively. If this conversation already knows a skill id/description/path or loaded its SKILL.md, reuse it directly; do not call search_skills again. Known id: locate_skill. Loaded SKILL.md names another skill: strip `namespace:`/leading `/`/`@`, then use locate_skill or search_skills.",
  );
  assert.match(SEARCH_TOOL.description, /reuse it directly/);
  assert.match(SEARCH_TOOL.description, /do not call search_skills again/);
  assert.match(SEARCH_TOOL.description, /locate_skill or search_skills/);
  assert.deepEqual(SEARCH_TOOL.inputSchema, SEARCH_INPUT_SCHEMA);
  assert.deepEqual(SEARCH_TOOL.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test("locate contract exposes the documented tool definition", () => {
  assert.equal(LOCATE_TOOL.name, "locate_skill");
  assert.equal(
    LOCATE_TOOL.description,
    "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
  );
  assert.deepEqual(LOCATE_TOOL.inputSchema, LOCATE_INPUT_SCHEMA);
  assert.deepEqual(LOCATE_TOOL.annotations, SEARCH_TOOL.annotations);
});

test("search input schema matches the documented shape", () => {
  assert.deepEqual(SEARCH_INPUT_SCHEMA, {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 15 },
      root: { type: "string" },
    },
    required: ["query"],
    additionalProperties: false,
  });
});

test("locate input schema matches the documented shape", () => {
  assert.deepEqual(LOCATE_INPUT_SCHEMA, {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  });
});

test("caps and hint prefix use the shared values", () => {
  assert.equal(MAX_QUERY_CHARS, 4000);
  assert.equal(MAX_ID_CHARS, 200);
  assert.equal(HINT_PREFIX, "[skill-router]");
});

test("parseSearchInput accepts documented shapes", () => {
  assert.deepEqual(parseSearchInput({ query: "pdf" }), { query: "pdf" });
  assert.deepEqual(parseSearchInput({ query: "", limit: 15, root: "library" }), {
    query: "",
    limit: 15,
    root: "library",
  });
});

test("parseSearchInput keeps an empty query valid", () => {
  assert.deepEqual(parseSearchInput({ query: "" }), { query: "" });
});

test("parseSearchInput rejects non-object input as an invalid query", () => {
  for (const input of [null, [], "query", 42, undefined]) {
    expectCatalogError(() => parseSearchInput(input), "INVALID_QUERY", "query must be a string");
  }
});

test("parseSearchInput accepts only plain objects", () => {
  class QueryInput {
    query = "pdf";
  }
  const customPrototype = Object.create({ query: "pdf" }) as Record<string, unknown>;
  for (const input of [new Date(), new QueryInput(), customPrototype]) {
    expectCatalogError(() => parseSearchInput(input), "INVALID_QUERY", "query must be a string");
  }

  const nullPrototype = Object.create(null) as Record<string, unknown>;
  nullPrototype.query = "pdf";
  assert.deepEqual(parseSearchInput(nullPrototype), { query: "pdf" });
});

test("parseSearchInput rejects present optional fields that are undefined", () => {
  expectCatalogError(
    () => parseSearchInput({ query: "x", limit: undefined }),
    "INVALID_QUERY",
    "limit must be an integer between 1 and 15",
  );
  expectCatalogError(
    () => parseSearchInput({ query: "x", root: undefined }),
    "INVALID_QUERY",
    "root must be a string",
  );
  assert.deepEqual(parseSearchInput({ query: "x" }), { query: "x" });
});

test("parseSearchInput rejects wrong field types", () => {
  expectCatalogError(() => parseSearchInput({ query: 5 }), "INVALID_QUERY", "query must be a string");
  expectCatalogError(() => parseSearchInput({ query: "x", root: 5 }), "INVALID_QUERY", "root must be a string");
  expectCatalogError(
    () => parseSearchInput({ query: "x", limit: "5" }),
    "INVALID_QUERY",
    "limit must be an integer between 1 and 15",
  );
});

test("parseSearchInput rejects unknown fields", () => {
  expectCatalogError(
    () => parseSearchInput({ query: "x", extra: true }),
    "INVALID_QUERY",
    "unknown field: extra",
  );
});

test("parseSearchInput rejects a blank query but accepts an empty one", () => {
  expectCatalogError(() => parseSearchInput({ query: "   " }), "INVALID_QUERY", "query must not be blank");
  expectCatalogError(() => parseSearchInput({ query: "\n\t" }), "INVALID_QUERY", "query must not be blank");
  assert.deepEqual(parseSearchInput({ query: "" }), { query: "" });
});

test("parseSearchInput enforces the limit range and integer type", () => {
  const message = "limit must be an integer between 1 and 15";
  expectCatalogError(() => parseSearchInput({ query: "x", limit: 0 }), "INVALID_QUERY", message);
  expectCatalogError(() => parseSearchInput({ query: "x", limit: 16 }), "INVALID_QUERY", message);
  expectCatalogError(() => parseSearchInput({ query: "x", limit: 1.5 }), "INVALID_QUERY", message);
  assert.deepEqual(parseSearchInput({ query: "x", limit: 1 }), { query: "x", limit: 1 });
  assert.deepEqual(parseSearchInput({ query: "x", limit: 15 }), { query: "x", limit: 15 });
});

test("parseSearchInput counts query code points, not UTF-16 units", () => {
  const atCap = astral(MAX_QUERY_CHARS);
  assert.equal(atCap.length, MAX_QUERY_CHARS * 2);
  assert.deepEqual(parseSearchInput({ query: atCap }), { query: atCap });
  expectCatalogError(
    () => parseSearchInput({ query: astral(MAX_QUERY_CHARS + 1) }),
    "INVALID_QUERY",
    "query exceeds 4000 characters",
  );
});

test("parseLocateInput accepts the documented shape", () => {
  assert.deepEqual(parseLocateInput({ id: "pdf" }), { id: "pdf" });
});

test("parseLocateInput rejects non-object input as an invalid id", () => {
  for (const input of [null, [], "pdf", 42, undefined]) {
    expectCatalogError(() => parseLocateInput(input), "INVALID_ID", "id must be a string");
  }
});

test("parseLocateInput accepts only plain objects", () => {
  class IdInput {
    id = "pdf";
  }
  const customPrototype = Object.create({ id: "pdf" }) as Record<string, unknown>;
  for (const input of [new Date(), new IdInput(), customPrototype]) {
    expectCatalogError(() => parseLocateInput(input), "INVALID_ID", "id must be a string");
  }

  const nullPrototype = Object.create(null) as Record<string, unknown>;
  nullPrototype.id = "pdf";
  assert.deepEqual(parseLocateInput(nullPrototype), { id: "pdf" });
});

test("parseLocateInput rejects wrong types and unknown fields", () => {
  expectCatalogError(() => parseLocateInput({ id: 5 }), "INVALID_ID", "id must be a string");
  expectCatalogError(
    () => parseLocateInput({ id: "pdf", extra: 1 }),
    "INVALID_ID",
    "unknown field: extra",
  );
});

test("parseLocateInput rejects a blank id", () => {
  expectCatalogError(() => parseLocateInput({ id: "   " }), "INVALID_ID", "id must not be empty");
  expectCatalogError(() => parseLocateInput({ id: "" }), "INVALID_ID", "id must not be empty");
});

test("parseLocateInput counts id code points, not UTF-16 units", () => {
  const atCap = astral(MAX_ID_CHARS);
  assert.equal(atCap.length, MAX_ID_CHARS * 2);
  assert.deepEqual(parseLocateInput({ id: atCap }), { id: atCap });
  expectCatalogError(
    () => parseLocateInput({ id: astral(MAX_ID_CHARS + 1) }),
    "INVALID_ID",
    "id exceeds 200 characters",
  );
});

test("parseLocateInput rejects a 201-character id", () => {
  expectCatalogError(
    () => parseLocateInput({ id: "a".repeat(MAX_ID_CHARS + 1) }),
    "INVALID_ID",
    "id exceeds 200 characters",
  );
});

interface SearchCall {
  query: string;
  options: SearchOptions | undefined;
}

function fakeSearchCatalog(response: SearchResponse) {
  const calls: SearchCall[] = [];
  return {
    calls,
    catalog: {
      async search(query: string, options?: SearchOptions): Promise<SearchResponse> {
        calls.push({ query, options });
        return response;
      },
    },
  };
}

test("executeSearch delegates parsed arguments and passes the result through", async () => {
  const response: SearchResponse = { totalIndexed: 1, returned: 0, results: [] };
  const { calls, catalog } = fakeSearchCatalog(response);

  const result = await executeSearch(catalog, { query: "pdf", limit: 3, root: "library" });

  assert.equal(result, response);
  assert.deepEqual(calls, [{ query: "pdf", options: { limit: 3, root: "library" } }]);
});

test("executeSearch omits options that were not supplied", async () => {
  const response: SearchResponse = { totalIndexed: 0, returned: 0, results: [] };
  const { calls, catalog } = fakeSearchCatalog(response);

  await executeSearch(catalog, { query: "" });

  assert.deepEqual(calls, [{ query: "", options: {} }]);
});

test("executeSearch validates before touching the catalog", async () => {
  const { calls, catalog } = fakeSearchCatalog({ totalIndexed: 0, returned: 0, results: [] });

  await assert.rejects(() => executeSearch(catalog, { query: "  " }), CatalogError);
  assert.deepEqual(calls, []);
});

const LOCATION: SkillLocation = {
  id: "pdf",
  name: "pdf",
  description: "PDF tooling",
  path: "C:\\skills\\pdf\\SKILL.md",
  baseDir: "C:\\skills\\pdf",
  sizeBytes: 100,
  topLevelDirs: ["references"],
  domain: "documents",
  root: "library",
};

function fakeLocateCatalog(location: SkillLocation) {
  const calls: string[] = [];
  return {
    calls,
    catalog: {
      async locate(id: string): Promise<SkillLocation> {
        calls.push(id);
        return location;
      },
    },
  };
}

test("executeLocate delegates the parsed id and passes the result through", async () => {
  const { calls, catalog } = fakeLocateCatalog(LOCATION);

  const result = await executeLocate(catalog, { id: "pdf" });

  assert.equal(result, LOCATION);
  assert.deepEqual(calls, ["pdf"]);
});

test("executeLocate validates before touching the catalog", async () => {
  const { calls, catalog } = fakeLocateCatalog({ ...LOCATION, topLevelDirs: [] });

  await assert.rejects(() => executeLocate(catalog, { id: "" }), CatalogError);
  assert.deepEqual(calls, []);
});

test("formatHintLine returns an empty string for no hits", () => {
  assert.equal(formatHintLine([]), "");
});

test("formatHintLine formats one hit exactly", () => {
  const line = formatHintLine([
    {
      id: "pdf",
      name: "pdf",
      summary: "Extract text from PDFs",
      path: "C:\\skills\\pdf\\SKILL.md",
      domain: "documents",
      sizeBytes: 10,
      score: 1,
      coverage: 1,
    },
  ]);

  assert.equal(line, "[skill-router] pdf may apply \u2014 Extract text from PDFs \u2014 C:\\skills\\pdf\\SKILL.md");
});

test("formatHintLine joins multiple hits with newlines", () => {
  const line = formatHintLine([
    {
      id: "pdf",
      name: "pdf",
      summary: "Extract text",
      path: "C:\\skills\\pdf\\SKILL.md",
      domain: "documents",
      sizeBytes: 10,
      score: 1,
      coverage: 1,
    },
    {
      id: "ocr",
      name: "ocr",
      summary: "Optical recognition",
      path: "C:\\skills\\ocr\\SKILL.md",
      domain: "documents",
      sizeBytes: 20,
      score: 0.5,
      coverage: 0.5,
    },
  ]);

  assert.equal(
    line,
    [
      "[skill-router] pdf may apply \u2014 Extract text \u2014 C:\\skills\\pdf\\SKILL.md",
      "[skill-router] ocr may apply \u2014 Optical recognition \u2014 C:\\skills\\ocr\\SKILL.md",
    ].join("\n"),
  );
});
