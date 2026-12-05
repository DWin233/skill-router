/**
 * OpenCode V2 server plugin for skill-router.
 *
 * The catalog runs in-process (no MCP child process). The plugin exposes two
 * constant-size tools (search_skills, locate_skill), embeds one bootstrap
 * skill, and registers a prompt hint hook. It intentionally installs no native
 * skills root; the host re-decodes the embedded skill from plain strings.
 *
 * Tool definitions and validation come from the shared `src/toolset.ts`
 * contract, so the plugin stays a thin host binding.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../core/config.ts";
import { Catalog } from "../core/catalog.ts";
import {
  HINT_PREFIX,
  LOCATE_TOOL,
  SEARCH_TOOL,
  executeLocate,
  executeSearch,
  formatHintLine,
  type ToolInputSchema,
} from "../toolset.ts";

function configPath(): string {
  return (
    process.env.SKILL_ROUTER_CONFIG?.trim() ||
    fileURLToPath(new URL("./config.jsonc", import.meta.url))
  );
}

function loadSkillText(): string {
  return readFileSync(fileURLToPath(new URL("./skills/skill-router/SKILL.md", import.meta.url)), "utf8");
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

export default {
  id: "skill-router",

  async setup(ctx: PluginContext): Promise<void> {
    const catalog = new Catalog(loadConfig(configPath()));
    const skillText = loadSkillText();
    const description = skillDescription(skillText);

    await ctx.tool.transform((editor: ToolEditor): void => {
      editor.add({
        name: SEARCH_TOOL.name,
        description: SEARCH_TOOL.description,
        input: SEARCH_TOOL.inputSchema,
        options: { codemode: false },
        async execute(input: unknown): Promise<ToolResult> {
          return { content: JSON.stringify(await executeSearch(catalog, input)) };
        },
      });

      editor.add({
        name: LOCATE_TOOL.name,
        description: LOCATE_TOOL.description,
        input: LOCATE_TOOL.inputSchema,
        options: { codemode: false },
        async execute(input: unknown): Promise<ToolResult> {
          return { content: JSON.stringify(await executeLocate(catalog, input)) };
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
        event.prompt.text = `${text}\n\n${formatHintLine(hits)}`;
      } catch {
        // Never block a prompt on hint generation.
      }
    });
  },
};
