import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isHookInvocation } from "../src/adapters/cli.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "cli-server.ts");
const FIXTURE_TMP = path.join(os.tmpdir(), "opencode", "skill-router", "cli");

function run(
  args: string[],
  input?: string,
  env?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, ...args], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Fixture dirs live under %TEMP%\opencode\skill-router\cli per the repo policy. */
function makeTempDir(name: string): string {
  fs.mkdirSync(FIXTURE_TMP, { recursive: true });
  return fs.mkdtempSync(path.join(FIXTURE_TMP, `${name}-`));
}

function rootsEnv(roots: Array<Record<string, unknown>>): Record<string, string> {
  return { CLI_FIXTURE_ROOTS: JSON.stringify(roots) };
}

test("search --json is path-only", async () => {
  const result = await run(["search", "demo", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.results[0].id, "demo");
  assert.equal(payload.results[0].description, "demo summary");
  assert.equal("summary" in payload.results[0], false);
  assert.equal("baseDir" in payload.results[0], false);
  assert.equal("body" in payload.results[0], false);
});

test("search text output prints the description", async () => {
  const result = await run(["search", "demo"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /demo\tdemo summary/);
});

test("locate --json includes topLevelDirs", async () => {
  const result = await run(["locate", "demo", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.topLevelDirs, ["references"]);
});

test("hint prints one skill-router line", async () => {
  const result = await run(["hint", "demo query"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /\[skill-router\] demo may apply/);
});

test("status --json reports counts", async () => {
  const result = await run(["status", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.entries, 1);
});

test("status --check-hosts reports central ok", async () => {
  const result = await run(["status", "--check-hosts"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload[0].status, "ok");
});

test("agy stdin hook returns a first-turn systemMessage", async () => {
  const result = await run(["hint", "--stdin-hook", "agy", "--json"], '{"lastUserInput":"demo query","invocationNum":0}');
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.injectSteps[0].systemMessage.systemMessage, /\[skill-router\] demo may apply/);
});

test("hint --json returns hits with coverage", async () => {
  const result = await run(["hint", "demo query", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.hits[0].id, "demo");
  assert.equal(typeof payload.hits[0].score, "number");
  assert.equal(payload.hits[0].coverage, 1);
  assert.deepEqual(Object.keys(payload.hits[0]).sort(), ["coverage", "id", "path", "score", "summary"]);
});

test("agy stdin hook always emits JSON with or without --json", async () => {
  const withJson = await run(
    ["hint", "--stdin-hook", "agy", "--json"],
    '{"lastUserInput":"demo query","invocationNum":0}',
  );
  assert.equal(withJson.code, 0);
  const payload = JSON.parse(withJson.stdout);
  assert.match(payload.injectSteps[0].systemMessage.systemMessage, /\[skill-router\]/);

  const withoutJson = await run(["hint", "--stdin-hook", "agy"], '{"lastUserInput":"demo query","invocationNum":0}');
  assert.equal(withoutJson.code, 0);
  assert.match(
    JSON.parse(withoutJson.stdout).injectSteps[0].systemMessage.systemMessage,
    /\[skill-router\]/,
  );
});

test("agy stdin hook emits empty injectSteps after the first invocation", async () => {
  const result = await run(
    ["hint", "--stdin-hook", "agy", "--json"],
    '{"lastUserInput":"demo query","invocationNum":1}',
  );
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.injectSteps, []);
});

test("agy stdin hook emits empty injectSteps when nothing matches", async () => {
  const result = await run(["hint", "--stdin-hook", "agy"], '{"lastUserInput":"no-hit","invocationNum":0}');
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout).injectSteps, []);
});

test("codex stdin hook emits hookSpecificOutput JSON", async () => {
  const result = await run(["hint", "--stdin-hook", "codex"], '{"prompt":"demo query"}');
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(payload.hookSpecificOutput.additionalContext, /\[skill-router\] demo may apply/);
});

test("codex stdin hook emits nothing on a miss", async () => {
  const result = await run(["hint", "--stdin-hook", "codex"], '{"prompt":"no-hit"}');
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
});

test("status --json remains unaffected", async () => {
  const result = await run(["status", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.indexed, 1);
  assert.equal(result.stdout.trim().startsWith("{"), true);
});

test("list --json returns searchable skills", async () => {
  const result = await run(["list", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.total, 1);
  assert.equal(payload.returned, 1);
  assert.deepEqual(
    payload.skills.map((skill: any) => skill.id),
    ["demo"],
  );
  assert.equal(payload.skills[0].excluded, false);
  assert.equal(payload.skills[0].path, "C:/skills/demo/SKILL.md");
});

test("list --all includes excluded skills", async () => {
  const result = await run(["list", "--json", "--all"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.total, 2);
  assert.equal(payload.returned, 2);
  assert.deepEqual(
    payload.skills.map((skill: any) => [skill.id, skill.excluded]),
    [
      ["demo", false],
      ["hidden", true],
    ],
  );
});

test("list filters by root and domain", async () => {
  const byRoot = await run(["list", "--json", "--root", "central"]);
  assert.equal(byRoot.code, 0);
  assert.equal(JSON.parse(byRoot.stdout).returned, 1);

  const byDomain = await run(["list", "--json", "--domain", "general"]);
  assert.equal(byDomain.code, 0);
  assert.equal(JSON.parse(byDomain.stdout).returned, 1);

  const none = await run(["list", "--json", "--root", "missing"]);
  assert.equal(none.code, 0);
  assert.equal(JSON.parse(none.stdout).returned, 0);
});

test("list prints TSV and rejects unknown arguments", async () => {
  const result = await run(["list"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^demo\tcentral\tgeneral\tC:\/skills\/demo\/SKILL\.md$/m);

  const bad = await run(["list", "extra"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown argument/);
});

test("unknown command exits 1", async () => {
  const result = await run(["nope"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unknown command/);
});

test("search parses -k/--root flags before the positional query", async () => {
  const result = await run(["search", "-k", "5", "--root", "central", "demo", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.results[0].id, "demo");
});

test("locate accepts --json before the positional id", async () => {
  const result = await run(["locate", "--json", "demo"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.id, "demo");
});

test("hint accepts --json before the positional text", async () => {
  const result = await run(["hint", "--json", "demo query"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.hits[0].id, "demo");
});

test("search without a query exits 1 with stderr", async () => {
  const result = await run(["search", "-k", "5"]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires a query/);
});

test("locate without an id exits 1 with stderr", async () => {
  const result = await run(["locate", "--json"]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires an id/);
});

test("only hint --stdin-hook is treated as a fail-open host hook", () => {
  assert.equal(isHookInvocation(["hint", "--stdin-hook", "codex"]), true);
  assert.equal(isHookInvocation(["--config", "x.jsonc", "hint", "--stdin-hook", "agy"]), true);
  assert.equal(isHookInvocation(["hint", "--stdin-hook", "bogus"]), false);
  assert.equal(isHookInvocation(["search", "--stdin-hook", "codex"]), false);
  assert.equal(isHookInvocation(["status", "--stdin-hook", "agy"]), false);
  assert.equal(isHookInvocation(["hint"]), false);
  assert.equal(isHookInvocation(["hint", "--config", "--stdin-hook", "codex"]), false);
  assert.equal(isHookInvocation(["--stdin-hook", "codex", "hint"]), true);
});

test("hint without text or --stdin-hook exits 1 with stderr", async () => {
  const result = await run(["hint", "--json"]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /requires text/);
});

test("hint rejects an unknown --stdin-hook with exit 1", async () => {
  const result = await run(["hint", "--stdin-hook", "bogus"], "{}");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /codex, agy/);
});

test("search rejects a query over 4000 characters as an argument error", async () => {
  const result = await run(["search", "x".repeat(4001)]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /4000/);
});

test("search accepts a query at the 4000-character boundary", async () => {
  const result = await run(["search", "x".repeat(4000), "--json"]);
  assert.equal(result.code, 0);
});

test("hint rejects text over 8000 characters as an argument error", async () => {
  const result = await run(["hint", "x".repeat(8001)]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /8000/);
});

test("hint --json emits pure JSON and no-hit exits 0", async () => {
  const jsonResult = await run(["hint", "no-hit", "--json"]);
  assert.equal(jsonResult.code, 0);
  assert.deepEqual(JSON.parse(jsonResult.stdout), { hits: [] });
  assert.equal(jsonResult.stdout.trim(), '{"hits":[]}');

  const textResult = await run(["hint", "no-hit"]);
  assert.equal(textResult.code, 0);
  assert.equal(textResult.stdout, "");
});

test("status --check-hosts reports ok for a readable root with a SKILL.md", async () => {
  const dir = makeTempDir("check-ok");
  try {
    fs.writeFileSync(path.join(dir, "SKILL.md"), "# demo\n");
    const result = await run(
      ["status", "--check-hosts"],
      undefined,
      rootsEnv([{ path: dir, label: "central", followSymlinks: true, allowedSymlinkTargets: [] }]),
    );
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(payload, [{ label: "central", path: dir, status: "ok" }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status --check-hosts probes nested skill files and categorized targets", async () => {
  const dir = makeTempDir("check-nested");
  try {
    const root = path.join(dir, "skills");
    const target = path.join(dir, "catalog");
    fs.mkdirSync(path.join(root, "alpha"), { recursive: true });
    fs.writeFileSync(path.join(root, "alpha", "SKILL.md"), "# alpha\n");
    fs.mkdirSync(path.join(target, "category", "beta"), { recursive: true });
    fs.writeFileSync(path.join(target, "category", "beta", "SKILL.md"), "# beta\n");

    const result = await run(
      ["status", "--check-hosts"],
      undefined,
      rootsEnv([{ path: root, label: "central", followSymlinks: true, allowedSymlinkTargets: [target] }]),
    );
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(
      payload.map((row: { label: string; status: string }) => [row.label, row.status]),
      [
        ["central", "ok"],
        ["symlink-target:central:1", "ok"],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status --check-hosts reports ok for a readable root without a SKILL.md", async () => {
  const dir = makeTempDir("check-empty");
  try {
    const result = await run(
      ["status", "--check-hosts", "--json"],
      undefined,
      rootsEnv([{ path: dir, label: "central", followSymlinks: true, allowedSymlinkTargets: [] }]),
    );
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload[0].status, "ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status --check-hosts reports missing for absent and non-directory roots", async () => {
  const dir = makeTempDir("check-missing");
  try {
    const absent = path.join(dir, "absent");
    const fileRoot = path.join(dir, "not-a-dir.txt");
    fs.writeFileSync(fileRoot, "x");
    const result = await run(
      ["status", "--check-hosts"],
      undefined,
      rootsEnv([
        { path: absent, label: "absent", followSymlinks: true, allowedSymlinkTargets: [] },
        { path: fileRoot, label: "file", followSymlinks: true, allowedSymlinkTargets: [] },
      ]),
    );
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(
      payload.map((row: { label: string; status: string }) => [row.label, row.status]),
      [
        ["absent", "missing"],
        ["file", "missing"],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "status --check-hosts reports denied for an unreadable root",
  { skip: process.platform === "win32" ? "POSIX permissions are required to simulate EACCES on Windows" : false },
  async () => {
    const dir = makeTempDir("check-denied");
    fs.chmodSync(dir, 0o000);
    try {
      const result = await run(
        ["status", "--check-hosts"],
        undefined,
        rootsEnv([{ path: dir, label: "locked", followSymlinks: true, allowedSymlinkTargets: [] }]),
      );
      assert.equal(result.code, 0);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload[0].status, "denied");
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("status --check-hosts gives each symlink target a unique label", async () => {
  const root = makeTempDir("check-targets-root");
  const targetA = makeTempDir("check-targets-a");
  const targetB = makeTempDir("check-targets-b");
  try {
    const result = await run(
      ["status", "--check-hosts"],
      undefined,
      rootsEnv([
        {
          path: root,
          label: "central",
          followSymlinks: true,
          allowedSymlinkTargets: [targetA, targetB],
        },
      ]),
    );
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout) as Array<{ label: string; status: string }>;
    assert.equal(payload.length, 3);
    assert.equal(new Set(payload.map((row) => row.label)).size, 3);
    assert.deepEqual(
      payload.map((row) => row.status),
      ["ok", "ok", "ok"],
    );
  } finally {
    for (const dir of [root, targetA, targetB]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
