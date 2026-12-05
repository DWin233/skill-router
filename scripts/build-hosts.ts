import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Builds the three host packages into dist/hosts/. Source templates live in
// hosts/; every package is self-contained (server bundle, config, bootstrap
// skill) and none of them registers the central library as a native skill root.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOSTS = path.join(ROOT, "hosts");
const DIST = path.join(ROOT, "dist", "hosts");
const SKILL = path.join(ROOT, "shared", "skills", "skill-router", "SKILL.md");
const CONFIG = path.join(HOSTS, "config.jsonc");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version as string;

function run(args: string[]): void {
  const result = spawnSync("bun", args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (result.error) {
    throw new Error(`bun ${args.join(" ")} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `bun ${args.join(" ")} failed (status ${result.status})\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
    );
  }
}

function reset(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function copy(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function copyDir(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true });
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function bundleServer(outfile: string): void {
  run(["build", "src/index.ts", "--target=node", "--format=esm", "--outfile", outfile]);
}

function addSharedSkillAndConfig(hostDir: string): void {
  copy(SKILL, path.join(hostDir, "skills", "skill-router", "SKILL.md"));
  copy(CONFIG, path.join(hostDir, "config.jsonc"));
}

/** Keep host manifests on the root package version instead of a second source. */
function syncVersion(file: string): void {
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  manifest.version = VERSION;
  writeJson(file, manifest);
}

reset(DIST);

// Codex: portable root plugin.json + mcp.json + hooks/hooks.json.
{
  const dir = path.join(DIST, "codex");
  copyDir(path.join(HOSTS, "codex"), dir);
  bundleServer(path.join(dir, "bin", "server.mjs"));
  addSharedSkillAndConfig(dir);
  syncVersion(path.join(dir, "plugin.json"));
}

// Agy: native plugin.json + mcp_config.json + hooks.json + rules/. The server
// bundle is byte-identical, so copy the one built for Codex.
{
  const dir = path.join(DIST, "agy");
  copyDir(path.join(HOSTS, "agy"), dir);
  copy(path.join(DIST, "codex", "bin", "server.mjs"), path.join(dir, "bin", "server.mjs"));
  addSharedSkillAndConfig(dir);
  syncVersion(path.join(dir, "plugin.json"));
}

// OpenCode: server plugin bundled from hosts/opencode/src/plugin.ts.
{
  const dir = path.join(DIST, "opencode");
  fs.mkdirSync(dir, { recursive: true });
  copy(path.join(HOSTS, "opencode", "package.json"), path.join(dir, "package.json"));
  syncVersion(path.join(dir, "package.json"));
  run([
    "build",
    "hosts/opencode/src/plugin.ts",
    "--target=node",
    "--format=esm",
    "--outfile",
    path.join(dir, "dist", "plugin.js"),
  ]);
  addSharedSkillAndConfig(dir);
}

// Codex marketplace: a real copy keeps every package path inside the
// marketplace root, which `codex plugin marketplace add` requires.
{
  const marketplace = path.join(DIST, "codex-marketplace");
  copyDir(path.join(DIST, "codex"), path.join(marketplace, "plugins", "skill-router"));
  writeJson(path.join(marketplace, ".agents", "plugins", "marketplace.json"), {
    name: "skill-router-local",
    interface: { displayName: "Skill Router Local" },
    plugins: [
      {
        name: "skill-router",
        source: { source: "local", path: "./plugins/skill-router" },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
    ],
  });
}

const summary = [
  `skill-router ${VERSION} host packages:`,
  ...["codex", "agy", "opencode", "codex-marketplace"].map((name) => {
    const dir = path.join(DIST, name);
    return `  ${path.relative(ROOT, dir)}  (${fs.readdirSync(dir).join(", ")})`;
  }),
];
process.stdout.write(`${summary.join("\n")}\n`);
