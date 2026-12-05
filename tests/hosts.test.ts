import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Catalog } from "../src/core/catalog.ts";
import { loadConfig } from "../src/core/config.ts";
import {
  HINT_PREFIX,
  LOCATE_INPUT_SCHEMA,
  LOCATE_TOOL,
  SEARCH_INPUT_SCHEMA,
  SEARCH_TOOL,
  formatHintLine,
} from "../src/toolset.ts";

// Acceptance tests for the Phase 3 host packages in dist/hosts/. They check the
// manifest shapes verified against Codex 0.169.0, Agy 1.5.24, and OpenCode V2,
// then exercise the packaged server/plugin themselves. No host configuration is
// read or written.

const ROOT = path.resolve(import.meta.dirname, "..");
const HOSTS = path.join(ROOT, "dist", "hosts");

const bunProbe = spawnSync("bun", ["--version"], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
const hasBun = bunProbe.status === 0;
const buildSkip = hasBun ? false : "bun is not available; cannot build dist/hosts";

let tempDir = "";
let libDir = "";
let configPath = "";
let agyAvailable = false;

const ALPHA_DESCRIPTION =
  "Handle alpha widget pipelines with frobnication and diagnostic reporting.";

function writeFixtureSkill(library: string, name: string, description: string): void {
  const dir = path.join(library, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${description}`, "---", "", `# ${name}`, "", "Fixture skill.", ""].join(
      "\n",
    ),
    "utf8",
  );
}

function buildFixture(): void {
  const built = spawnSync("bun", ["run", "build:hosts"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
  });
  assert.equal(
    built.status,
    0,
    `bun run build:hosts failed\nstdout:\n${built.stdout ?? ""}\nstderr:\n${built.stderr ?? ""}`,
  );

  tempDir = path.join(os.tmpdir(), "opencode", "skill-router", "hosts", randomUUID());
  libDir = path.join(tempDir, "library");
  fs.mkdirSync(libDir, { recursive: true });
  writeFixtureSkill(libDir, "alpha-tool", ALPHA_DESCRIPTION);
  writeFixtureSkill(
    libDir,
    "beta-tool",
    "Beta widget pipelines with diagnostic reporting and frobnication.",
  );

  configPath = path.join(tempDir, "config.jsonc");
  fs.writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        roots: [
          { path: libDir, label: "fixture", followSymlinks: false, allowedSymlinkTargets: [] },
        ],
        rules: {
          "alpha-tool": ["alpha", "widget"],
          "beta-tool": ["beta", "widget"],
        },
        hint: {
          enabled: true,
          limit: 2,
          minScore: 4,
          minCoverage: 0.5,
          minQueryChars: 8,
          minQueryTerms: 2,
          maxSummaryChars: 80,
          earlyExit: true,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  agyAvailable = spawnSync("agy", ["--version"], { encoding: "utf8", timeout: 30_000 }).status === 0;
}

after(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function readJson<T = any>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function listDir(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

interface RpcClient {
  request(method: string, params?: unknown): Promise<any>;
  notify(method: string, params?: unknown): void;
  close(): void;
}

function startServer(
  server: string,
  args: string[] = ["--config", configPath, "mcp"],
  env: NodeJS.ProcessEnv = process.env,
): RpcClient {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [server, ...args], {
    cwd: ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, (value: any) => void>();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        try {
          const message = JSON.parse(line);
          if (typeof message.id === "number" && pending.has(message.id)) {
            pending.get(message.id)!(message);
            pending.delete(message.id);
          }
        } catch {
          // Protocol errors surface through request timeouts.
        }
      }
      index = buffer.indexOf("\n");
    }
  });

  return {
    request(method, params) {
      const id = nextId++;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`,
      );
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }, 15_000);
        pending.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
    notify(method, params) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`,
      );
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

function runHook(
  host: "codex" | "agy",
  server: string,
  payload: Record<string, unknown>,
  extraArgs: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(
    process.execPath,
    [server, "--config", configPath, "hint", "--stdin-hook", host, ...extraArgs],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000, input: JSON.stringify(payload) },
  );
}

before(() => {
  if (!hasBun) return;
  buildFixture();
});

test("codex package carries the portable manifest and stdio MCP config", { skip: buildSkip }, () => {
  const dir = path.join(HOSTS, "codex");
  const manifest = readJson(path.join(dir, "plugin.json"));
  assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(manifest.name, "skill-router");
  assert.equal(manifest.version, readJson(path.join(ROOT, "package.json")).version);
  assert.equal(manifest.extensions["com.openai"].hooks, "./hooks/hooks.json");

  const mcp = readJson(path.join(dir, "mcp.json"));
  assert.equal(mcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  const server = mcp.mcpServers["skill-router"];
  assert.equal(server.type, "stdio");
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/bin/server.mjs", "mcp"]);
  assert.ok(fs.existsSync(path.join(dir, "bin", "server.mjs")));

  const hooks = readJson(path.join(dir, "hooks", "hooks.json"));
  const handler = hooks.hooks.UserPromptSubmit[0].hooks[0];
  assert.equal(handler.type, "command");
  assert.equal(handler.command, 'node "${PLUGIN_ROOT}/bin/server.mjs" hint --stdin-hook codex');
  assert.equal(handler.command.includes("--config"), false);
  assert.match(handler.command, /\$\{PLUGIN_ROOT\}/);
});

test("codex marketplace keeps the plugin copy inside its own root", { skip: buildSkip }, () => {
  const marketplace = path.join(HOSTS, "codex-marketplace");
  const catalog = readJson(path.join(marketplace, ".agents", "plugins", "marketplace.json"));
  assert.equal(catalog.name, "skill-router-local");
  const entry = catalog.plugins[0];
  assert.equal(entry.name, "skill-router");
  assert.equal(entry.source.source, "local");
  assert.equal(entry.source.path, "./plugins/skill-router");

  const pluginDir = path.resolve(marketplace, entry.source.path);
  assert.equal(pluginDir.startsWith(marketplace + path.sep), true);
  assert.ok(fs.existsSync(path.join(pluginDir, "plugin.json")));
  assert.ok(fs.existsSync(path.join(pluginDir, "bin", "server.mjs")));
  assert.deepEqual(listDir(path.join(pluginDir, "skills")), ["skill-router"]);
});

test("agy package carries the native manifest, MCP config, and hooks", { skip: buildSkip }, () => {
  const dir = path.join(HOSTS, "agy");
  const manifest = readJson(path.join(dir, "plugin.json"));
  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.equal(manifest.name, "skill-router");
  assert.equal(manifest.version, readJson(path.join(ROOT, "package.json")).version);
  assert.ok(fs.existsSync(path.join(dir, manifest.logo)));

  const mcp = readJson(path.join(dir, "mcp_config.json"));
  const server = mcp.mcpServers.router;
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${PLUGIN_ROOT}/bin/server.mjs", "mcp"]);
  assert.equal("cwd" in server, false);
  assert.equal(server.tools.search_skills.eager, true);
  assert.equal(server.tools.locate_skill.eager, true);
  assert.equal(server.env.SKILL_ROUTER_CONFIG, "${PLUGIN_ROOT}/config.jsonc");

  const hooks = readJson(path.join(dir, "hooks.json"));
  const handlers = hooks["router-hint"].PreInvocation;
  assert.ok(Array.isArray(handlers));
  assert.equal(handlers[0].type, "command");
  assert.equal(handlers[0].command, "node bin/server.mjs hint --stdin-hook agy");
  assert.equal(handlers[0].command.includes("--config"), false);
  assert.match(handlers[0].command, /bin\/server\.mjs/);
  assert.equal(handlers[0].command.includes("${PLUGIN_ROOT}"), false);
});

test("opencode package exports a bundled plugin with no external imports", { skip: buildSkip }, () => {
  const dir = path.join(HOSTS, "opencode");
  const pkg = readJson(path.join(dir, "package.json"));
  assert.equal(pkg.name, "skill-router");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.version, readJson(path.join(ROOT, "package.json")).version);
  assert.equal(pkg.exports["."], "./plugin.js");

  const plugin = fs.readFileSync(path.join(dir, "plugin.js"), "utf8");
  assert.ok(plugin.length > 0);
  assert.equal(/from\s+["']@opencode/.test(plugin), false);
  assert.equal(/from\s+["']effect["']/.test(plugin), false);
});

test("each package ships only the bootstrap skill, never a native root", { skip: buildSkip }, () => {
  const template = fs.readFileSync(path.join(ROOT, "hosts", "config.template.jsonc"), "utf8");
  for (const host of ["codex", "agy", "opencode"]) {
    const root = path.join(HOSTS, host);
    assert.deepEqual(listDir(path.join(root, "skills")), ["skill-router"], `${host} skills root`);
    const skill = fs.readFileSync(path.join(root, "skills", "skill-router", "SKILL.md"), "utf8");
    assert.match(skill, /^---\r?\nname: skill-router\r?\n/);
    assert.match(skill, /## Skill chaining/);

    const config = fs.readFileSync(path.join(root, "config.jsonc"), "utf8");
    assert.equal(config, template, `${host} config must ship the public template`);
    assert.match(config, /"~\/\.skills-manager\/skills"/);
    assert.equal(config.includes(root.replaceAll("\\", "/")), false);
  }
});

test("source host directories are self-contained for direct install", { skip: buildSkip }, () => {
  for (const host of ["codex", "agy", "opencode"]) {
    const root = path.join(ROOT, "hosts", host);
    assert.deepEqual(listDir(path.join(root, "skills")), ["skill-router"], `${host} source skills root`);
    assert.ok(fs.existsSync(path.join(root, "config.jsonc")), `${host} source config`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, "hosts", "codex", "bin", "server.mjs")));
  assert.ok(fs.existsSync(path.join(ROOT, "hosts", "agy", "bin", "server.mjs")));
  assert.ok(fs.existsSync(path.join(ROOT, "hosts", "opencode", "plugin.js")));
  assert.ok(fs.existsSync(path.join(ROOT, "src", "hosts", "opencode.ts")));
  assert.equal(fs.existsSync(path.join(ROOT, "hosts", "opencode", "src")), false);
  assert.equal(listDir(path.join(ROOT, "hosts", "opencode")).some((name) => name.endsWith(".ts")), false);
});

test("packaged codex server lists exactly the two read-only tools", { skip: buildSkip }, async () => {
  const client = startServer(path.join(HOSTS, "codex", "bin", "server.mjs"));
  try {
    const init = await client.request("initialize", { protocolVersion: "2025-11-25" });
    assert.equal(init.result.serverInfo.name, "skill-router");
    client.notify("notifications/initialized");
    const tools = await client.request("tools/list");
    assert.deepEqual(
      tools.result.tools.map((tool: { name: string }) => tool.name).sort(),
      ["locate_skill", "search_skills"],
    );
    for (const tool of tools.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} must stay read-only`);
      assert.equal(tool.annotations.destructiveHint, false);
    }

    const search = await client.request("tools/call", {
      name: "search_skills",
      arguments: { query: "alpha widget" },
    });
    const searchPayload = JSON.parse(search.result.content[0].text);
    assert.ok(searchPayload.results.some((hit: { id: string }) => hit.id === "alpha-tool"));
    assert.equal(searchPayload.results.some((hit: { body?: unknown }) => "body" in hit), false);

    const locate = await client.request("tools/call", {
      name: "locate_skill",
      arguments: { id: "alpha-tool" },
    });
    const locatePayload = JSON.parse(locate.result.content[0].text);
    assert.equal(locatePayload.id, "alpha-tool");
    assert.deepEqual(locatePayload.topLevelDirs, []);
  } finally {
    client.close();
  }
});

test("packaged server defaults to PLUGIN_DATA and seeds it from the package template", { skip: buildSkip }, async (t) => {
  const pluginData = fs.mkdtempSync(path.join(tempDir, "plugin-data-"));
  const home = fs.mkdtempSync(path.join(tempDir, "home-"));
  t.after(() => {
    fs.rmSync(pluginData, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  // The package template resolves its root through `~`, so point the child's
  // home at a directory that holds the fixture skills.
  const homeSkills = path.join(home, ".skills-manager", "skills");
  writeFixtureSkill(homeSkills, "alpha-tool", ALPHA_DESCRIPTION);
  writeFixtureSkill(
    homeSkills,
    "beta-tool",
    "Beta widget pipelines with diagnostic reporting and frobnication.",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLUGIN_DATA: pluginData,
    USERPROFILE: home,
    HOME: home,
  };
  delete env.SKILL_ROUTER_CONFIG;

  const server = path.join(HOSTS, "codex", "bin", "server.mjs");
  const client = startServer(server, ["mcp"], env);
  try {
    const init = await client.request("initialize", { protocolVersion: "2025-11-25" });
    assert.equal(init.result.serverInfo.name, "skill-router");
    client.notify("notifications/initialized");
    const search = await client.request("tools/call", {
      name: "search_skills",
      arguments: { query: "alpha widget" },
    });
    const searchPayload = JSON.parse(search.result.content[0].text);
    assert.ok(searchPayload.results.some((hit: { id: string }) => hit.id === "alpha-tool"));
  } finally {
    client.close();
  }

  const seeded = path.join(pluginData, "config.jsonc");
  assert.equal(fs.existsSync(seeded), true, "PLUGIN_DATA config must be seeded");
  assert.equal(
    fs.readFileSync(seeded, "utf8"),
    fs.readFileSync(path.join(HOSTS, "codex", "config.jsonc"), "utf8"),
  );
});

test("codex hook injects additionalContext as valid JSON", { skip: buildSkip }, () => {
  const run = runHook("codex", path.join(HOSTS, "codex", "bin", "server.mjs"), {
    prompt: "alpha widget",
    hook_event_name: "UserPromptSubmit",
  });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(payload.hookSpecificOutput.additionalContext, /\[skill-router\] alpha-tool may apply/);
});

test("agy hook injects a systemMessage on turn 0 only", { skip: buildSkip }, () => {
  const server = path.join(HOSTS, "agy", "bin", "server.mjs");
  const first = runHook("agy", server, {
    lastUserInput: "alpha widget",
    invocationNum: 0,
  });
  assert.equal(first.status, 0, first.stderr);
  const payload = JSON.parse(first.stdout);
  assert.match(payload.injectSteps[0].systemMessage.systemMessage, /\[skill-router\] alpha-tool/);

  const later = runHook("agy", server, {
    lastUserInput: "alpha widget",
    invocationNum: 1,
  });
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(JSON.parse(later.stdout).injectSteps, []);
});

test("host hooks fail open when the config is missing", { skip: buildSkip }, () => {
  const missing = path.join(tempDir, "missing.jsonc");
  for (const host of ["codex", "agy"] as const) {
    const server = path.join(HOSTS, host, "bin", "server.mjs");
    const payload =
      host === "agy"
        ? { lastUserInput: "alpha widget", invocationNum: 0 }
        : { prompt: "alpha widget" };
    const run = spawnSync(
      process.execPath,
      [server, "--config", missing, "hint", "--stdin-hook", host],
      { cwd: ROOT, encoding: "utf8", timeout: 60_000, input: JSON.stringify(payload) },
    );
    assert.equal(run.status, 0, `${host}: ${run.stderr}`);
    assert.equal(run.stdout, "", `${host} must not inject on a broken config`);
    assert.equal(run.stderr, "", `${host} must stay silent`);
  }
});

test("codex hook emits one JSON string for multiple hits and ignores --json", { skip: buildSkip }, () => {
  const run = runHook(
    "codex",
    path.join(HOSTS, "codex", "bin", "server.mjs"),
    { prompt: "alpha beta widget" },
    ["--json"],
  );
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  const context = payload.hookSpecificOutput.additionalContext;
  const lines = context.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line: string) => line.startsWith("[skill-router]")));
});

test("hook fail-open also covers errors raised after the catalog loads", { skip: buildSkip }, () => {
  const huge = "a".repeat(8001);

  const codex = runHook("codex", path.join(HOSTS, "codex", "bin", "server.mjs"), {
    prompt: huge,
  });
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal(codex.stdout, "");
  assert.equal(codex.stderr, "");

  const agy = runHook("agy", path.join(HOSTS, "agy", "bin", "server.mjs"), {
    lastUserInput: huge,
    invocationNum: 0,
  });
  assert.equal(agy.status, 0, agy.stderr);
  assert.deepEqual(JSON.parse(agy.stdout).injectSteps, []);
});

const realLibrary = path.join(os.homedir(), ".skills-manager", "skills");
const realSkip = !hasBun
  ? buildSkip
  : fs.existsSync(realLibrary)
    ? false
    : "real skill library is not present";

test("both hook manifests work from the package root with relative paths", { skip: realSkip }, () => {
  for (const host of ["codex", "agy"] as const) {
    const cwd = path.join(HOSTS, host);
    const payload =
      host === "agy"
        ? { lastUserInput: "zotero 文献管理", invocationNum: 0 }
        : { prompt: "zotero 文献管理" };
    const run = spawnSync(
      process.execPath,
      ["bin/server.mjs", "hint", "--stdin-hook", host, "--config", "config.jsonc"],
      { cwd, encoding: "utf8", timeout: 60_000, input: JSON.stringify(payload) },
    );
    assert.equal(run.status, 0, `${host}: ${run.stderr}`);
    const parsed = JSON.parse(run.stdout);
    const line =
      host === "agy"
        ? parsed.injectSteps[0].systemMessage.systemMessage
        : parsed.hookSpecificOutput.additionalContext;
    assert.match(line, /zotero-suite/);
  }
});

test("agy validate --strict accepts the source and built packages", { skip: buildSkip }, (t) => {
  if (!agyAvailable) {
    t.skip("agy CLI is not available");
    return;
  }
  for (const dir of [path.join(ROOT, "hosts", "agy"), path.join(HOSTS, "agy")]) {
    const run = spawnSync("agy", ["plugin", "validate", "--strict", "--json", dir], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(run.status, 0, `${dir}\n${run.stdout ?? ""}\n${run.stderr ?? ""}`);
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report.findings, [], dir);
    assert.equal(report.components.skills, 1, dir);
    assert.equal(report.components.hooks, 1, dir);
    assert.equal(report.components.mcpServers, 1, dir);
  }
});

test("opencode plugin registers 2 tools, 1 skill, and a working prompt hint", { skip: buildSkip }, async () => {
  const previousConfig = process.env.SKILL_ROUTER_CONFIG;
  const previousHint = process.env.SKILL_ROUTER_HINT;
  process.env.SKILL_ROUTER_CONFIG = configPath;
  try {
    const pluginUrl = `${pathToFileURL(path.join(ROOT, "hosts", "opencode", "plugin.js")).href}?v=${randomUUID()}`;
    const mod = (await import(pluginUrl)) as {
      default: { id: string; setup: (ctx: unknown) => Promise<void> };
    };
    assert.equal(mod.default.id, "skill-router");

    const tools: Array<{
      name: string;
      description: string;
      input: unknown;
      options: { codemode: boolean };
      execute: (input: unknown) => Promise<{ content: string }>;
    }> = [];
    let skill: Record<string, unknown> | undefined;
    let promptHook: ((event: { prompt: { text: string } }) => Promise<void>) | undefined;

    await mod.default.setup({
      tool: {
        transform: async (fn: (editor: { add: (tool: (typeof tools)[number]) => void }) => void) => {
          fn({ add: (tool) => tools.push(tool) });
        },
      },
      skill: {
        transform: async (fn: (editor: { add: (value: Record<string, unknown>) => void }) => void) => {
          fn({ add: (value) => (skill = value) });
        },
      },
      session: {
        hook: async (
          _name: "prompt",
          fn: (event: { prompt: { text: string } }) => Promise<void>,
        ) => {
          promptHook = fn;
        },
      },
    });

    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["locate_skill", "search_skills"]);
    assert.ok(tools.every((tool) => tool.options.codemode === false));
    const search = tools.find((tool) => tool.name === "search_skills")!;
    const locate = tools.find((tool) => tool.name === "locate_skill")!;
    assert.deepEqual(search.input, SEARCH_INPUT_SCHEMA);
    assert.equal(search.description, SEARCH_TOOL.description);
    assert.deepEqual(locate.input, LOCATE_INPUT_SCHEMA);
    assert.equal(locate.description, LOCATE_TOOL.description);
    assert.equal(skill?.id, "skill-router");
    assert.match(String(skill?.content), /^---\r?\nname: skill-router\r?\n/);
    assert.equal(skill?.path, "skill://skill-router/SKILL.md");
    assert.match(String(skill?.description), /^Discover and route to 200\+ local domain skills/);

    const result = JSON.parse((await search.execute({ query: "alpha widget" })).content);
    assert.ok(result.results.some((hit: { id: string }) => hit.id === "alpha-tool"));
    assert.equal(result.results.some((hit: { body?: unknown }) => "body" in hit), false);
    await assert.rejects(() => search.execute({ query: "   " }), /must not be blank/);
    await assert.rejects(
      () => search.execute({ query: "alpha widget", bogus: true }),
      /unknown field: bogus/,
    );
    await assert.rejects(
      () => search.execute({ query: "alpha", limit: undefined }),
      /limit must be an integer between 1 and 15/,
    );
    await assert.rejects(() => search.execute(null), /query must be a string/);

    const located = JSON.parse((await locate.execute({ id: "alpha-tool" })).content);
    assert.equal(located.id, "alpha-tool");
    await assert.rejects(() => locate.execute({ id: "  " }), /must not be empty/);
    await assert.rejects(
      () => locate.execute({ id: "alpha-tool", extra: 1 }),
      /unknown field: extra/,
    );
    await assert.rejects(() => locate.execute([]), /id must be a string/);

    const event = { prompt: { text: "alpha widget" } };
    await promptHook!(event);
    assert.match(event.prompt.text, /\[skill-router\] alpha-tool may apply/);

    // Multiple hits: the appended block must be exactly the shared format.
    const multi = { prompt: { text: "alpha beta widget" } };
    await promptHook!(multi);
    const expectedHits = await new Catalog(loadConfig(configPath)).hint("alpha beta widget");
    const expectedLine = formatHintLine(expectedHits);
    assert.equal(expectedHits.length, 2);
    assert.equal(expectedLine.split("\n").length, 2);
    assert.ok(expectedLine.split("\n").every((line) => line.startsWith(`${HINT_PREFIX} `)));
    assert.equal(multi.prompt.text, `alpha beta widget\n\n${expectedLine}`);

    const firstCount = event.prompt.text.split("[skill-router]").length - 1;
    await promptHook!(event);
    assert.equal(event.prompt.text.split("[skill-router]").length - 1, firstCount);

    process.env.SKILL_ROUTER_HINT = "0";
    const disabled = { prompt: { text: "alpha widget" } };
    await promptHook!(disabled);
    assert.equal(disabled.prompt.text, "alpha widget");
  } finally {
    if (previousConfig === undefined) delete process.env.SKILL_ROUTER_CONFIG;
    else process.env.SKILL_ROUTER_CONFIG = previousConfig;
    if (previousHint === undefined) delete process.env.SKILL_ROUTER_HINT;
    else process.env.SKILL_ROUTER_HINT = previousHint;
  }
});
