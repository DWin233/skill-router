import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  installSkill,
  runInstallSkillCommand,
  type InstallHost,
} from "../src/adapters/install-skill.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE = path.join(ROOT, "shared", "skills", "skill-router", "SKILL.md");
const SOURCE_TEXT = readFileSync(SOURCE, "utf8");
const HOST_SKILL_COPIES = ["agy", "codex", "opencode"].map((host) =>
  path.join(ROOT, "hosts", host, "skills", "skill-router", "SKILL.md"),
);
const FIXTURE_TMP = path.join(os.tmpdir(), "opencode", "skill-router", "install-skill");

function makeHome(name: string): string {
  mkdirSync(FIXTURE_TMP, { recursive: true });
  return mkdtempSync(path.join(FIXTURE_TMP, `${name}-`));
}

function targetFor(home: string, host: InstallHost): string {
  const relative =
    host === "codex"
      ? path.join(".codex", "skills", "skill-router", "SKILL.md")
      : host === "agy"
        ? path.join(".gemini", "config", "skills", "skill-router", "SKILL.md")
        : path.join(".config", "opencode", "skills", "skill-router", "SKILL.md");
  return path.join(home, relative);
}

function writeConflict(home: string, host: InstallHost): string {
  const target = targetFor(home, host);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "custom skill\n", "utf8");
  return target;
}

test("bootstrap SKILL.md copies stay identical and document session-local reuse", () => {
  for (const copy of HOST_SKILL_COPIES) {
    assert.equal(readFileSync(copy, "utf8"), SOURCE_TEXT, `${copy} differs from shared source`);
  }
  assert.match(SOURCE_TEXT, /already contains a skill/i);
  assert.match(SOURCE_TEXT, /reuse (?:it|that skill|the known skill).*directly/i);
  assert.match(SOURCE_TEXT, /do not call `search_skills` again/i);
  assert.match(SOURCE_TEXT, /unsure whether a skill exists/i);
});

test("installs the bootstrap skill for every host under a temp home", () => {
  const home = makeHome("all");
  try {
    const results = installSkill({ host: "all", home });
    assert.deepEqual(
      results.map((result) => result.host),
      ["codex", "agy", "opencode"],
    );
    for (const result of results) {
      assert.equal(result.status, "created");
      assert.equal(result.path, targetFor(home, result.host));
      assert.equal(readFileSync(result.path, "utf8"), SOURCE_TEXT);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reports unchanged when the target already matches the source", () => {
  const home = makeHome("unchanged");
  try {
    installSkill({ host: "opencode", home });
    const [result] = installSkill({ host: "opencode", home });
    assert.equal(result?.status, "unchanged");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("refuses to overwrite a different target without --force", () => {
  const home = makeHome("conflict");
  try {
    const target = writeConflict(home, "opencode");
    assert.throws(() => installSkill({ host: "opencode", home }), /--force/);
    assert.equal(readFileSync(target, "utf8"), "custom skill\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("overwrites a different target when force is set", () => {
  const home = makeHome("force");
  try {
    const target = writeConflict(home, "opencode");
    const [result] = installSkill({ host: "opencode", home, force: true });
    assert.equal(result?.status, "updated");
    assert.equal(readFileSync(target, "utf8"), SOURCE_TEXT);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("preflights every target before writing when installing all", () => {
  const home = makeHome("preflight");
  try {
    writeConflict(home, "codex");
    assert.throws(() => installSkill({ host: "all", home }), /--force/);
    assert.equal(existsSync(targetFor(home, "agy")), false);
    assert.equal(existsSync(targetFor(home, "opencode")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("rejects an unknown host", () => {
  const home = makeHome("bad-host");
  try {
    assert.throws(() => installSkill({ host: "bogus" as InstallHost, home }), /host must be one of/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install-skill CLI works without a skill-router config", () => {
  const home = makeHome("cli");
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, "src", "index.ts"), "install-skill", "--host", "opencode"],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          SKILL_ROUTER_CONFIG: "",
          PLUGIN_DATA: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(targetFor(home, "opencode"), "utf8"), SOURCE_TEXT);
    assert.match(result.stdout, /created\s+opencode/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install-skill CLI reports a conflict and an unknown host", async () => {
  const home = makeHome("cli-errors");
  try {
    writeConflict(home, "opencode");
    await assert.rejects(
      runInstallSkillCommand(["--host", "opencode"], { home }),
      /--force/,
    );
    await assert.rejects(
      runInstallSkillCommand(["--host", "bogus"], { home }),
      /host must be one of/,
    );
    await assert.rejects(runInstallSkillCommand([], { home }), /requires --host/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
