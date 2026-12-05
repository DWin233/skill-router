/**
 * OpenCode V2 server plugin for skill-router.
 *
 * The catalog runs in-process (no MCP child process). The plugin exposes two
 * constant-size tools (search_skills, locate_skill), embeds one bootstrap
 * skill, and registers a prompt hint hook. It intentionally installs no native
 * skills root; the host re-decodes the embedded skill from plain strings.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../../src/core/config.ts";
import { Catalog } from "../../../src/core/catalog.ts";
import type { SearchOptions } from "../../../src/core/types.ts";

const HINT_PREFIX = "[skill-router]";

function configPath(): string {
  return (
    process.env.SKILL_ROUTER_CONFIG?.trim() ||
    fileURLToPath(new URL("../config.jsonc", import.meta.url))
  );
}

function loadSkillText(): string {
  return readFileSync(fileURLToPath(new URL("../skills/skill-router/SKILL.md", import.meta.url)), "utf8");
}

/** Read the skill description from its frontmatter so it cannot drift. */
function skillDescription(content: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (!frontmatter) return undefined;
  const line = frontmatter.split(/\r?\n/).find((entry) => entry.startsWith("description:"));
  const value = line?.slice("description:".length).trim();
  return value ? value : undefined;
}

// ---------------------------------------------------------------------------
// Minimal host shapes. The plugin only relies on these capabilities; the host
// owns the real implementations and re-decodes them at runtime.
// ---------------------------------------------------------------------------

interface ToolInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

interface ToolResult {
  content: string;
}

interface PluginTool {
  name: string;
  description: string;
  input: ToolInputSchema;
  options: { codemode: boolean };
  execute: (input: unknown) => Promise<ToolResult>;
}

interface ToolEditor {
  add(tool: PluginTool): void;
}

interface ToolApi {
  transform(fn: (editor: ToolEditor) => void | Promise<void>): Promise<void>;
}

interface PluginSkill {
  id: string;
  name: string;
  description?: string;
  autoinvoke: boolean;
  path: string;
  content: string;
}

interface SkillEditor {
  add(skill: PluginSkill): void;
}

interface SkillApi {
  transform(fn: (editor: SkillEditor) => void | Promise<void>): Promise<void>;
}

interface PromptEvent {
  prompt: { text: string };
}

interface SessionApi {
  hook(name: "prompt", handler: (event: PromptEvent) => Promise<void>): Promise<void>;
}

export interface PluginContext {
  tool: ToolApi;
  skill: SkillApi;
  session: SessionApi;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readArgs(input: unknown, tool: string): Record<string, unknown> {
  if (!isRecord(input)) throw new Error(`${tool}: arguments must be an object`);
  return input;
}

export default {
  id: "skill-router",

  async setup(ctx: PluginContext): Promise<void> {
    const catalog = new Catalog(loadConfig(configPath()));
    const skillText = loadSkillText();
    const description = skillDescription(skillText);

    await ctx.tool.transform((editor: ToolEditor): void => {
      editor.add({
        name: "search_skills",
        description:
          "Search local skills for specialized workflows when the task may need a skill not already in context. Returns id, summary, absolute SKILL.md path, domain, and size; read the returned path natively. For a known skill id, use locate_skill instead.",
        input: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 15 },
            root: { type: "string" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input: unknown): Promise<ToolResult> {
          const args = readArgs(input, "search_skills");
          if (typeof args.query !== "string") {
            throw new Error("search_skills: query must be a string");
          }
          // UTF-16 length bounds the spread: one code point is at most two units.
          if (args.query.length > 8000 || [...args.query].length > 4000) {
            throw new Error("search_skills: query exceeds 4000 characters");
          }
          if (args.query.length > 0 && args.query.trim() === "") {
            throw new Error("search_skills: query must not be blank");
          }
          const opts: SearchOptions = {};
          if (args.limit !== undefined) {
            if (
              typeof args.limit !== "number" ||
              !Number.isInteger(args.limit) ||
              args.limit < 1 ||
              args.limit > 15
            ) {
              throw new Error("search_skills: limit must be an integer between 1 and 15");
            }
            opts.limit = args.limit;
          }
          if (args.root !== undefined) {
            if (typeof args.root !== "string") {
              throw new Error("search_skills: root must be a string");
            }
            opts.root = args.root;
          }
          const result = await catalog.search(args.query, opts);
          return { content: JSON.stringify(result) };
        },
      });

      editor.add({
        name: "locate_skill",
        description:
          "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
        input: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input: unknown): Promise<ToolResult> {
          const args = readArgs(input, "locate_skill");
          if (typeof args.id !== "string") {
            throw new Error("locate_skill: id must be a string");
          }
          if (args.id.length > 400 || [...args.id].length > 200) {
            throw new Error("locate_skill: id exceeds 200 characters");
          }
          if (args.id.trim() === "") {
            throw new Error("locate_skill: id must not be empty");
          }
          const result = await catalog.locate(args.id);
          return { content: JSON.stringify(result) };
        },
      });
    });

    await ctx.skill.transform((editor: SkillEditor): void => {
      editor.add({
        id: "skill-router",
        name: "skill-router",
        ...(description ? { description } : {}),
        autoinvoke: true,
        path: "skill://skill-router/SKILL.md",
        content: skillText,
      });
    });

    await ctx.session.hook("prompt", async (event: PromptEvent): Promise<void> => {
      try {
        if (process.env.SKILL_ROUTER_HINT === "0") return;
        const text = event.prompt.text;
        if (typeof text !== "string" || text.length === 0) return;
        if (text.startsWith("/")) return;
        if (text.includes(HINT_PREFIX)) return;
        const hits = await catalog.hint(text);
        if (hits.length === 0) return;
        const lines = hits.map(
          (hit) => `${HINT_PREFIX} ${hit.id} may apply — ${hit.summary} — ${hit.path}`,
        );
        event.prompt.text = `${text}\n\n${lines.join("\n")}`;
      } catch {
        // Never block a prompt on hint generation.
      }
    });
  },
};
