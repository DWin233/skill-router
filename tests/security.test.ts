import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isPathInside,
  checkRelativePath,
  safeRealpath,
  lstatStamp,
  statStamp,
  isAllowedLinkTarget,
  normalizeForCompare,
} from "../src/core/security.ts";

const sandbox = path.join(os.tmpdir(), "opencode", "skill-router", "security");
const runDir = path.join(sandbox, `run-${process.pid}-${Date.now()}`);

function ensureRunDir(): void {
  fs.mkdirSync(runDir, { recursive: true });
}

function writeFile(file: string, text = "hello"): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

after(() => {
  fs.rmSync(runDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(sandbox);
  } catch {
    // Another concurrent run may still use the sandbox.
  }
});

test("isPathInside accepts the same path and descendants", () => {
  const base = path.join(runDir, "inside");
  const parent = path.join(base, "root");
  const child = path.join(parent, "a", "b");
  assert.equal(isPathInside(parent, parent), true);
  assert.equal(isPathInside(parent, child), true);
  assert.equal(isPathInside(parent + path.sep, child), true);
});

test("isPathInside rejects parent escapes and siblings", () => {
  const base = path.join(runDir, "inside");
  const parent = path.join(base, "root");
  assert.equal(isPathInside(parent, path.join(parent, "..", "sibling")), false);
  assert.equal(isPathInside(parent, path.join(base, "other")), false);
  assert.equal(isPathInside(parent, base), false);
});

test(
  "isPathInside rejects cross-drive paths",
  { skip: process.platform !== "win32" },
  () => {
    assert.equal(isPathInside("C:\\root", "D:\\root\\child"), false);
    assert.equal(isPathInside("C:\\root", "C:\\root\\child"), true);
    assert.equal(isPathInside("C:\\Root", "c:\\root\\child"), true);
  },
);

test("checkRelativePath accepts normal relative skill paths", () => {
  const good = [
    "references/a.md",
    "SKILL.md",
    "a/b/c-d_e.md",
    "dir.with.dots/file.txt",
    "console.md",
    "nullable.md",
    "com10.txt",
  ];
  for (const rel of good) {
    assert.deepEqual(checkRelativePath(rel), { ok: true, value: rel }, rel);
  }
});

test("checkRelativePath rejects unsafe paths", () => {
  const bad: Array<[string, string]> = [
    ["empty", ""],
    ["dot", "."],
    ["dot-dot", ".."],
    ["parent escape", "../a"],
    ["nested parent", "a/../b"],
    ["nested dot", "a/./b"],
    ["absolute posix", "/etc/passwd"],
    ["absolute windows", "C:/Windows/system.ini"],
    ["drive relative", "C:foo"],
    ["unc forward", "//server/share/file.md"],
    ["unc backslash", "\\\\server\\share\\file.md"],
    ["backslash", "a\\b"],
    ["trailing slash", "a/"],
    ["leading slash", "/a"],
    ["consecutive slash", "a//b"],
    ["nul byte", "a\u0000b"],
    ["ads", "readme.md:stream"],
    ["reserved CON", "CON"],
    ["reserved NUL with extension", "NUL.txt"],
    ["reserved AUX", "aux"],
    ["reserved PRN", "prn"],
    ["reserved COM1", "COM1"],
    ["reserved LPT9 with extension", "lpt9.md"],
    ["reserved in subdir", "dir/CON/x"],
    ["too long", "x".repeat(513)],
  ];
  for (const [label, rel] of bad) {
    const result = checkRelativePath(rel);
    assert.equal(result.ok, false, `${label} should be rejected`);
    if (!result.ok) assert.ok(result.reason.length > 0, `${label} needs a reason`);
  }

  for (const value of [null, undefined, 42, {}, []]) {
    const result = checkRelativePath(value as unknown as string);
    assert.equal(result.ok, false);
  }
});

test("safeRealpath returns null for a missing path", () => {
  ensureRunDir();
  assert.equal(safeRealpath(path.join(runDir, "does-not-exist")), null);
});

test("safeRealpath resolves an existing file", () => {
  ensureRunDir();
  const file = writeFile(path.join(runDir, "real", "file.txt"));
  assert.equal(safeRealpath(file), fs.realpathSync.native(file));
});

test("lstatStamp and statStamp expose dev:ino:size:mtimeMs:ctimeMs", () => {
  ensureRunDir();
  const file = writeFile(path.join(runDir, "stamp", "stamp.txt"));
  const lstamp = lstatStamp(file);
  const sstamp = statStamp(file);
  assert.ok(lstamp);
  assert.ok(sstamp);
  assert.match(lstamp, /^\d+:\d+:\d+:\d+:\d+$/);
  assert.match(sstamp, /^\d+:\d+:\d+:\d+:\d+$/);
  assert.equal(lstamp, sstamp);
});

test("lstatStamp and statStamp return null when stat fails", () => {
  ensureRunDir();
  const missing = path.join(runDir, "stamp", "missing.txt");
  assert.equal(lstatStamp(missing), null);
  assert.equal(statStamp(missing), null);
});

test("isAllowedLinkTarget accepts links inside root or allowed targets", () => {
  ensureRunDir();
  const root = path.join(runDir, "links", "root");
  const allowed = path.join(runDir, "links", "allowed");
  const outside = path.join(runDir, "links", "outside");
  const rootFile = writeFile(path.join(root, "skill", "SKILL.md"));
  const allowedFile = writeFile(path.join(allowed, "skill", "SKILL.md"));
  const outsideFile = writeFile(path.join(outside, "skill", "SKILL.md"));

  const rootReal = fs.realpathSync.native(root);
  const allowedReal = fs.realpathSync.native(allowed);
  const outsideReal = fs.realpathSync.native(outsideFile);

  assert.equal(
    isAllowedLinkTarget(fs.realpathSync.native(rootFile), rootReal, []),
    true,
  );
  assert.equal(
    isAllowedLinkTarget(fs.realpathSync.native(allowedFile), rootReal, [allowedReal]),
    true,
  );
  assert.equal(isAllowedLinkTarget(outsideReal, rootReal, [allowedReal]), false);
});

test("isAllowedLinkTarget ignores missing allowed targets without throwing", () => {
  ensureRunDir();
  const root = path.join(runDir, "targets", "root");
  const allowed = path.join(runDir, "targets", "allowed");
  fs.mkdirSync(root, { recursive: true });
  const allowedFile = writeFile(path.join(allowed, "skill", "SKILL.md"));
  const rootReal = fs.realpathSync.native(root);
  const missing = path.join(runDir, "targets", "missing");
  const linkReal = fs.realpathSync.native(allowedFile);

  assert.equal(isAllowedLinkTarget(linkReal, rootReal, [missing]), false);
  assert.equal(isAllowedLinkTarget(linkReal, rootReal, [missing, allowed]), true);
});

test(
  "normalizeForCompare unifies Windows drive letters and case",
  { skip: process.platform !== "win32" },
  () => {
    assert.equal(
      normalizeForCompare("C:\\Root\\Foo"),
      normalizeForCompare("c:/root/foo"),
    );
    assert.notEqual(
      normalizeForCompare("C:\\Root\\Foo"),
      normalizeForCompare("D:\\Root\\Foo"),
    );
  },
);
