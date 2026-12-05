import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Builds the three host packages. Each hosts/<name> directory is a
// self-contained distributable: it carries its server/plugin bundle, config,
// and bootstrap skill, so a host can install it directly from a source tag.
// dist/hosts/ is the assembled copy used by release zips and the local Codex
// marketplace.
//
// Hosts always ship the public config template. A developer's personal
// hosts/config.jsonc stays untracked and is passed explicitly with --config.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOSTS = path.join(ROOT, "hosts");
const DIST = path.join(ROOT, "dist", "hosts");
const SKILL = path.join(ROOT, "shared", "skills", "skill-router", "SKILL.md");
const CONFIG_TEMPLATE = path.join(HOSTS, "config.template.jsonc");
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
  copy(CONFIG_TEMPLATE, path.join(hostDir, "config.jsonc"));
}

/** Keep host manifests on the root package version without reformatting them. */
function syncVersion(file: string): void {
  const source = fs.readFileSync(file, "utf8");
  const next = source.replace(/("version"\s*:\s*")[^"]*(")/, `$1${VERSION}$2`);
  if (next !== source) fs.writeFileSync(file, next, "utf8");
}

// Build the self-contained source packages first. Agy installs from a GitHub
// source tag, so its bin/ must exist in the repository, not only in dist/.
const codexDir = path.join(HOSTS, "codex");
const agyDir = path.join(HOSTS, "agy");
const opencodeDir = path.join(HOSTS, "opencode");

bundleServer(path.join(codexDir, "bin", "server.mjs"));
copy(path.join(codexDir, "bin", "server.mjs"), path.join(agyDir, "bin", "server.mjs"));
addSharedSkillAndConfig(codexDir);
addSharedSkillAndConfig(agyDir);
syncVersion(path.join(codexDir, "plugin.json"));
syncVersion(path.join(agyDir, "plugin.json"));

run([
  "build",
  "src/hosts/opencode.ts",
  "--target=node",
  "--format=esm",
  "--outfile",
  path.join(opencodeDir, "plugin.js"),
]);
addSharedSkillAndConfig(opencodeDir);
syncVersion(path.join(opencodeDir, "package.json"));

// Assembled copies for release zips, local Codex marketplace installation, and
// users who prefer to point a host at dist/.
reset(DIST);
copyDir(codexDir, path.join(DIST, "codex"));
copyDir(agyDir, path.join(DIST, "agy"));

const opencodeDist = path.join(DIST, "opencode");
fs.mkdirSync(opencodeDist, { recursive: true });
copy(path.join(opencodeDir, "package.json"), path.join(opencodeDist, "package.json"));
copy(path.join(opencodeDir, "plugin.js"), path.join(opencodeDist, "plugin.js"));
copy(path.join(opencodeDir, "config.jsonc"), path.join(opencodeDist, "config.jsonc"));
copyDir(path.join(opencodeDir, "skills"), path.join(opencodeDist, "skills"));

// Codex marketplace: a real copy keeps every package path inside the
// marketplace root, which `codex plugin marketplace add` requires.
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

const summary = [
  `skill-router ${VERSION} host packages:`,
  ...["codex", "agy", "opencode", "codex-marketplace"].map((name) => {
    const dir = path.join(DIST, name);
    return `  ${path.relative(ROOT, dir)}  (${fs.readdirSync(dir).join(", ")})`;
  }),
];
process.stdout.write(`${summary.join("\n")}\n`);
