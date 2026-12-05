import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// The host packages are thin templates rendered by scripts/install-hosts.ps1.
// They must run the repository source (`node <repo>/src/index.ts mcp`) and must
// never carry a bundled server.mjs or a per-host config copy again.

const ROOT = path.resolve(import.meta.dirname, "..");
const HOSTS = path.join(ROOT, "hosts");
const HOST_IDS = ["codex", "agy", "opencode"];

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

function parseJson(relative: string): Record<string, any> {
  return JSON.parse(read(relative)) as Record<string, any>;
}

test("MCP templates point at the repo entry point and the rendered config", () => {
  for (const relative of ["hosts/codex/mcp.json", "hosts/agy/mcp_config.json"]) {
    const text = read(relative);
    assert.ok(text.includes("{{SKILL_ROUTER_REPO}}"), `${relative} lost the repo placeholder`);
    assert.ok(text.includes("{{SKILL_ROUTER_CONFIG}}"), `${relative} lost the config placeholder`);
    assert.equal(text.includes("bin/server.mjs"), false, `${relative} still points at a bundle`);
    assert.equal(text.includes("${PLUGIN_ROOT}"), false, `${relative} still uses PLUGIN_ROOT`);
    assert.doesNotThrow(() => JSON.parse(text), `${relative} is not valid JSON`);
  }

  const codex = parseJson("hosts/codex/mcp.json");
  assert.deepEqual(codex.mcpServers["skill-router"].args, [
    "{{SKILL_ROUTER_REPO}}/src/index.ts",
    "mcp",
  ]);
  assert.equal(codex.mcpServers["skill-router"].env.SKILL_ROUTER_CONFIG, "{{SKILL_ROUTER_CONFIG}}");

  const agy = parseJson("hosts/agy/mcp_config.json");
  const agyRouter = agy.mcpServers.router;
  assert.equal(agyRouter.command, "node");
  assert.deepEqual(agyRouter.args, ["{{SKILL_ROUTER_REPO}}/src/index.ts", "mcp"]);
  assert.deepEqual(agyRouter.tools, {
    search_skills: { eager: true },
    locate_skill: { eager: true },
  });
  assert.equal(agyRouter.env.SKILL_ROUTER_CONFIG, "{{SKILL_ROUTER_CONFIG}}");
});

test("hook templates invoke the repo entry point", () => {
  for (const relative of ["hosts/codex/hooks/hooks.json", "hosts/agy/hooks.json"]) {
    const text = read(relative);
    assert.ok(text.includes("{{SKILL_ROUTER_REPO}}"), `${relative} lost the repo placeholder`);
    assert.ok(text.includes("src/index.ts"), `${relative} does not call the entry point`);
    assert.equal(text.includes("bin/server.mjs"), false, `${relative} still points at a bundle`);
    assert.doesNotThrow(() => JSON.parse(text), `${relative} is not valid JSON`);
  }

  const codexHooks = parseJson("hosts/codex/hooks/hooks.json");
  const codexCommand = codexHooks.hooks.UserPromptSubmit[0].hooks[0].command as string;
  assert.ok(codexCommand.includes('--stdin-hook codex'), "codex hook lost its host flag");
  assert.ok(codexCommand.includes("--config"), "codex hook lost --config");

  const agyHooks = parseJson("hosts/agy/hooks.json");
  const agyCommand = agyHooks["router-hint"].PreInvocation[0].command as string;
  assert.ok(agyCommand.includes('--stdin-hook agy'), "agy hook lost its host flag");
  assert.ok(agyCommand.includes("--config"), "agy hook lost --config");
});

test("opencode plugin.js is a thin loader, not a bundle", () => {
  const relative = "hosts/opencode/plugin.js";
  const text = read(relative);
  assert.ok(text.includes("{{SKILL_ROUTER_IMPORT}}"), `${relative} lost the import placeholder`);
  assert.ok(Buffer.byteLength(text, "utf8") < 500, `${relative} is too large to be a thin loader`);
  assert.equal(text.includes("Catalog"), false, `${relative} still embeds the catalog`);
  assert.equal(text.includes("search_skills"), false, `${relative} still defines tools`);
  assert.match(text, /export default plugin/);

  const pkg = parseJson("hosts/opencode/package.json");
  assert.deepEqual(pkg.files, ["plugin.js", "skills"]);
  assert.deepEqual(pkg.exports, { ".": "./plugin.js" });
});

test("no bundled server or per-host config copy remains", () => {
  for (const host of HOST_IDS) {
    assert.equal(
      fs.existsSync(path.join(HOSTS, host, "bin", "server.mjs")),
      false,
      `hosts/${host}/bin/server.mjs must not exist`,
    );
    assert.equal(
      fs.existsSync(path.join(HOSTS, host, "config.jsonc")),
      false,
      `hosts/${host}/config.jsonc must not exist`,
    );
  }

  const configCopies: string[] = [];
  for (const entry of fs.readdirSync(HOSTS, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name === "config.jsonc") {
      configCopies.push(path.join(entry.parentPath, entry.name));
    }
  }
  assert.deepEqual(configCopies, [], "host templates must not ship a personal config");
});

test("shared template and opencode plugin source are present", () => {
  assert.ok(fs.existsSync(path.join(ROOT, "shared", "config.template.jsonc")));
  assert.ok(fs.existsSync(path.join(ROOT, "src", "hosts", "opencode.ts")));
});
