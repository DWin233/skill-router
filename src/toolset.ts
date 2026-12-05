import { CatalogError } from "./core/catalog.ts";
import type { Catalog } from "./core/catalog.ts";
import type { HintHit, SearchOptions, SearchResponse, SkillLocation } from "./core/types.ts";

/** Tool-level input limits, shared by every host binding. */
export const MAX_QUERY_CHARS = 4000;
export const MAX_ID_CHARS = 200;

/** Prefix for the prompt hint lines. */
export const HINT_PREFIX = "[skill-router]";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolInputSchema {
  /** Keep the type structurally compatible with raw JSON Schema consumers. */
  [key: string]: unknown;
  type: "object";
  properties: Record<string, { type: "string" | "integer"; minimum?: number; maximum?: number }>;
  required: string[];
  additionalProperties: false;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations: ToolAnnotations;
}

export interface SearchInput {
  query: string;
  limit?: number;
  root?: string;
}

export interface LocateInput {
  id: string;
}

const TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const SEARCH_INPUT_SCHEMA: ToolInputSchema = {
  type: "object",
  properties: {
    query: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 15 },
    root: { type: "string" },
  },
  required: ["query"],
  additionalProperties: false,
};

export const LOCATE_INPUT_SCHEMA: ToolInputSchema = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
  additionalProperties: false,
};

export const SEARCH_TOOL: ToolDefinition = {
  name: "search_skills",
  description:
    "Search local skills when a task may need a specialized skill not already in context. Returns id, summary, path, domain, and size; read it natively. For a known id, use locate_skill. If a loaded SKILL.md names another skill, strip `namespace:`/leading `/`/`@`, then use locate_skill or search_skills.",
  inputSchema: SEARCH_INPUT_SCHEMA,
  annotations: TOOL_ANNOTATIONS,
};

export const LOCATE_TOOL: ToolDefinition = {
  name: "locate_skill",
  description:
    "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
  inputSchema: LOCATE_INPUT_SCHEMA,
  annotations: TOOL_ANNOTATIONS,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknown(input: Record<string, unknown>, allowed: readonly string[], code: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new CatalogError(code, `unknown field: ${key}`);
  }
}

export function parseSearchInput(input: unknown): SearchInput {
  if (!isRecord(input)) throw new CatalogError("INVALID_QUERY", "query must be a string");
  rejectUnknown(input, ["query", "limit", "root"], "INVALID_QUERY");

  const query = input.query;
  if (typeof query !== "string") throw new CatalogError("INVALID_QUERY", "query must be a string");
  if (query.length > 0 && query.trim() === "") {
    throw new CatalogError("INVALID_QUERY", "query must not be blank");
  }
  if ([...query].length > MAX_QUERY_CHARS) {
    throw new CatalogError("INVALID_QUERY", "query exceeds 4000 characters");
  }

  let limit: number | undefined;
  if (input.limit !== undefined) {
    if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 15) {
      throw new CatalogError("INVALID_QUERY", "limit must be an integer between 1 and 15");
    }
    limit = input.limit;
  }

  let root: string | undefined;
  if (input.root !== undefined) {
    if (typeof input.root !== "string") throw new CatalogError("INVALID_QUERY", "root must be a string");
    root = input.root;
  }

  return {
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

export function parseLocateInput(input: unknown): LocateInput {
  if (!isRecord(input)) throw new CatalogError("INVALID_ID", "id must be a string");
  rejectUnknown(input, ["id"], "INVALID_ID");

  const id = input.id;
  if (typeof id !== "string") throw new CatalogError("INVALID_ID", "id must be a string");
  if (id.trim() === "") throw new CatalogError("INVALID_ID", "id must not be empty");
  if ([...id].length > MAX_ID_CHARS) throw new CatalogError("INVALID_ID", "id exceeds 200 characters");

  return { id };
}

export async function executeSearch(
  catalog: Pick<Catalog, "search">,
  input: unknown,
): Promise<SearchResponse> {
  const parsed = parseSearchInput(input);
  const options: SearchOptions = {};
  if (parsed.limit !== undefined) options.limit = parsed.limit;
  if (parsed.root !== undefined) options.root = parsed.root;
  return catalog.search(parsed.query, options);
}

export async function executeLocate(
  catalog: Pick<Catalog, "locate">,
  input: unknown,
): Promise<SkillLocation> {
  const parsed = parseLocateInput(input);
  return catalog.locate(parsed.id);
}

/** Render hint hits as one exact line per hit, joined by newlines. */
export function formatHintLine(hits: readonly HintHit[]): string {
  return hits
    .map((hit) => `${HINT_PREFIX} ${hit.id} may apply — ${hit.summary} — ${hit.path}`)
    .join("\n");
}
