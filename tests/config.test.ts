import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  ConfigError,
  isExcluded,
  loadConfig,
  parseJsonc,
  resolveConfigPath,
} from "../src/core/config.ts";

const FIXTURE_ROOT = path.join(os.tmpdir(), "opencode", "skill-router");

async function makeCase(t: TestContext): Promise<string> {
  await mkdir(FIXTURE_ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(FIXTURE_ROOT, "config-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function writeConfig(dir: string, content: string, name = "config.jsonc"): Promise<string> {
  const file = path.join(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
  return file;
}

function withHome(t: TestContext, home: string): void {
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  t.after(() => {
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
}

function isConfigError(err: unknown): err is ConfigError {
  return err instanceof ConfigError && err.code === "CONFIG_ERROR";
}

// ---------------------------------------------------------------------------
// parseJsonc
// ---------------------------------------------------------------------------

test("strips line and block comments outside strings", () => {
  const text = `{
    // leading comment
    "url": "https://example.com/a//b",
    "note": "keep /* this */ too",
    /* block
       comment */
    "n": 1
  }`;
  assert.deepEqual(parseJsonc(text), {
    url: "https://example.com/a//b",
    note: "keep /* this */ too",
    n: 1,
  });
});

test("removes trailing commas in objects and arrays", () => {
  assert.deepEqual(parseJsonc('{"a":[1,2,3,],"b":{"c":1,},}'), {
    a: [1, 2, 3],
    b: { c: 1 },
  });
  assert.deepEqual(parseJsonc('{"a":1, // trailing\n}'), { a: 1 });
});

test("tracks escaped quotes while stripping comments and commas", () => {
  const text = String.raw`{"s":"say \"hi\" // not a comment","t":"trail, ]","n":2,}`;
  assert.deepEqual(parseJsonc(text), {
    s: 'say "hi" // not a comment',
    t: "trail, ]",
    n: 2,
  });
});

test("reports invalid JSONC as CONFIG_ERROR", () => {
  assert.throws(() => parseJsonc("{ nope }"), isConfigError);
  assert.throws(() => parseJsonc('{"a": /* unterminated'), isConfigError);
});

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

test("returns null when no config file exists", async (t) => {
  const dir = await makeCase(t);
  const missing = path.join(dir, "does-not-exist.jsonc");
  assert.equal(resolveConfigPath(missing, {}), null);
});

test("prefers explicit path over env and default", async (t) => {
  const dir = await makeCase(t);
  const explicit = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":3}}',
    "explicit.jsonc",
  );
  const fromEnv = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":7}}',
    "env.jsonc",
  );

  const chosen = resolveConfigPath(explicit, { SKILL_ROUTER_CONFIG: fromEnv });
  assert.equal(chosen, explicit);

  const fromPath = resolveConfigPath(undefined, { SKILL_ROUTER_CONFIG: fromEnv });
  assert.equal(fromPath, fromEnv);
});

test("resolves a relative explicit path against the working directory", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(dir, '{"roots":[{"path":"skills"}]}', "relative.jsonc");
  const relative = path.relative(process.cwd(), file);
  assert.equal(resolveConfigPath(relative, {}), file);
});

test("resolves the default config under the home directory", async (t) => {
  const dir = await makeCase(t);
  const home = path.join(dir, "home");
  const expected = path.join(home, ".config", "skill-router", "config.jsonc");
  await writeConfig(path.dirname(expected), '{"roots":[{"path":"skills"}]}', "config.jsonc");
  withHome(t, home);

  assert.equal(resolveConfigPath(undefined, {}), expected);

  const config = loadConfig(undefined, {});
  assert.equal(config.configPath, expected);
  assert.equal(config.roots[0]?.path, path.join(path.dirname(expected), "skills"));
});

test("expands ~ in an explicit config path", async (t) => {
  const dir = await makeCase(t);
  const home = path.join(dir, "home");
  const expected = await writeConfig(home, '{"roots":[{"path":"skills"}]}', "cfg.jsonc");
  withHome(t, home);

  assert.equal(resolveConfigPath("~/cfg.jsonc", {}), expected);
  assert.equal(loadConfig("~/cfg.jsonc", {}).configPath, expected);
});

// ---------------------------------------------------------------------------
// PLUGIN_DATA config
// ---------------------------------------------------------------------------

test("prefers the PLUGIN_DATA config under env and explicit overrides", async (t) => {
  const dir = await makeCase(t);
  const pluginData = path.join(dir, "plugin-data");
  const pluginConfig = await writeConfig(
    pluginData,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":6}}',
  );
  const home = path.join(dir, "home");
  await writeConfig(
    path.join(home, ".config", "skill-router"),
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":4}}',
  );
  withHome(t, home);

  const pluginEnv = { PLUGIN_DATA: pluginData };
  assert.equal(resolveConfigPath(undefined, pluginEnv), pluginConfig);

  const fromEnv = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":7}}',
    "env.jsonc",
  );
  assert.equal(
    resolveConfigPath(undefined, { ...pluginEnv, SKILL_ROUTER_CONFIG: fromEnv }),
    fromEnv,
  );

  const explicit = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":3}}',
    "explicit.jsonc",
  );
  assert.equal(
    resolveConfigPath(explicit, { ...pluginEnv, SKILL_ROUTER_CONFIG: fromEnv }),
    explicit,
  );
});

test("seeds the PLUGIN_DATA config from the template once and never overwrites it", async (t) => {
  const dir = await makeCase(t);
  const pluginData = path.join(dir, "plugin-data");
  const template = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":8}}',
    "template.jsonc",
  );

  const config = loadConfig(undefined, { PLUGIN_DATA: pluginData }, template);
  const target = path.join(pluginData, "config.jsonc");
  assert.equal(config.configPath, target);
  assert.equal(config.search.defaultLimit, 8);

  await writeFile(
    target,
    '{"roots":[{"path":"skills"}],"search":{"defaultLimit":2}}',
    "utf8",
  );
  const second = loadConfig(undefined, { PLUGIN_DATA: pluginData }, template);
  assert.equal(second.configPath, target);
  assert.equal(second.search.defaultLimit, 2);
});

test("does not fall back to the home default when PLUGIN_DATA has no config", async (t) => {
  const dir = await makeCase(t);
  const pluginData = path.join(dir, "plugin-data");
  const home = path.join(dir, "home");
  await writeConfig(
    path.join(home, ".config", "skill-router"),
    '{"roots":[{"path":"skills"}]}',
  );
  withHome(t, home);

  const expected = path.join(pluginData, "config.jsonc");
  assert.equal(resolveConfigPath(undefined, { PLUGIN_DATA: pluginData }), null);
  assert.throws(
    () => loadConfig(undefined, { PLUGIN_DATA: pluginData }),
    (err) => isConfigError(err) && err.message.includes(expected),
  );
});

// ---------------------------------------------------------------------------
// Missing config
// ---------------------------------------------------------------------------

test("throws CONFIG_ERROR with the searched path when the file is missing", async (t) => {
  const dir = await makeCase(t);
  const missing = path.join(dir, "missing.jsonc");
  assert.equal(resolveConfigPath(missing, {}), null);
  assert.throws(
    () => loadConfig(missing, {}),
    (err) => isConfigError(err) && err.message.includes(missing),
  );
});

test("throws CONFIG_ERROR when SKILL_ROUTER_CONFIG points at a missing file", async (t) => {
  const dir = await makeCase(t);
  const missing = path.join(dir, "env-missing.jsonc");
  assert.throws(
    () => loadConfig(undefined, { SKILL_ROUTER_CONFIG: missing }),
    (err) => isConfigError(err) && err.message.includes(missing),
  );
});

test("does not fall back to the default when an explicit path is missing", async (t) => {
  const dir = await makeCase(t);
  const home = path.join(dir, "home");
  await writeConfig(
    path.join(home, ".config", "skill-router"),
    '{"roots":[{"path":"skills"}]}',
    "config.jsonc",
  );
  withHome(t, home);

  const missing = path.join(dir, "nope.jsonc");
  assert.throws(
    () => loadConfig(missing, {}),
    (err) => isConfigError(err) && err.message.includes(missing),
  );
});

// ---------------------------------------------------------------------------
// Defaults and merging
// ---------------------------------------------------------------------------

test("fills config defaults and records configPath", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(dir, '{"roots":[{"path":"skills"}]}');

  const config = loadConfig(file, {});
  assert.equal(config.configPath, file);
  assert.deepEqual(config.roots, [
    {
      path: path.join(dir, "skills"),
      label: "skills",
      followSymlinks: true,
      allowedSymlinkTargets: [],
    },
  ]);
  assert.deepEqual(config.exclude, []);
  assert.deepEqual(config.search, {
    defaultLimit: 5,
    maxLimit: 15,
    minScore: 1.5,
  });
  assert.deepEqual(config.index, {
    bodyPrefixChars: 2048,
    maxPrefixLines: 40,
    maxHeadings: 6,
    maxTriggerClauses: 12,
  });
  assert.deepEqual(config.rules, {});
  assert.deepEqual(config.aliases, []);
  assert.deepEqual(config.limits, {
    maxDepth: 4,
    maxSkills: 2000,
    maxSkillBytes: 131072,
    maxFrontmatterBytes: 8192,
    refreshTtlMs: 30000,
  });
  assert.deepEqual(config.hint, {
    enabled: true,
    limit: 2,
    minScore: 4.0,
    minCoverage: 0.5,
    minQueryChars: 8,
    minQueryTerms: 2,
    maxSummaryChars: 80,
    earlyExit: true,
  });
});

test("merges user values over defaults", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    `{
      // user overrides
      "roots": [{"path": "skills"}],
      "search": {"defaultLimit": 9, "minScore": 2.25},
      "index": {"maxHeadings": 3},
      "limits": {"maxSkills": 50},
      "hint": {"limit": 4, "earlyExit": false}
    }`,
  );

  const config = loadConfig(file, {});
  assert.equal(config.search.defaultLimit, 9);
  assert.equal(config.search.maxLimit, 15);
  assert.equal(config.search.minScore, 2.25);
  assert.equal(config.index.maxHeadings, 3);
  assert.equal(config.index.bodyPrefixChars, 2048);
  assert.equal(config.limits.maxSkills, 50);
  assert.equal(config.limits.maxDepth, 4);
  assert.equal(config.hint.limit, 4);
  assert.equal(config.hint.earlyExit, false);
  assert.equal(config.hint.minScore, 4.0);
});

test("clamps numeric values into their allowed ranges", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    `{
      "roots": [{"path": "skills"}],
      "search": {"defaultLimit": 99, "maxLimit": 100},
      "index": {"maxHeadings": -1},
      "limits": {"maxDepth": 0, "refreshTtlMs": -10},
      "hint": {"limit": 0, "minCoverage": 2, "minScore": -1, "maxSummaryChars": 0}
    }`,
  );

  const config = loadConfig(file, {});
  assert.equal(config.search.maxLimit, 15);
  assert.equal(config.search.defaultLimit, 15);
  assert.equal(config.index.maxHeadings, 0);
  assert.equal(config.limits.maxDepth, 1);
  assert.equal(config.limits.refreshTtlMs, 0);
  assert.equal(config.hint.limit, 1);
  assert.equal(config.hint.minCoverage, 1);
  assert.equal(config.hint.minScore, 0);
  assert.equal(config.hint.maxSummaryChars, 1);
});

test("ignores unknown config keys", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    `{
      "roots": [{"path": "skills"}],
      "search": {"maxSummaryChars": -5},
      "index": {"maxDescriptionChars": 10, "locateDescriptionChars": 10}
    }`,
  );

  const config = loadConfig(file, {});
  assert.deepEqual(config.search, { defaultLimit: 5, maxLimit: 15, minScore: 1.5 });
  assert.deepEqual(config.index, {
    bodyPrefixChars: 2048,
    maxPrefixLines: 40,
    maxHeadings: 6,
    maxTriggerClauses: 12,
  });
  assert.deepEqual(Object.keys(config.search).sort(), ["defaultLimit", "maxLimit", "minScore"]);
  assert.deepEqual(Object.keys(config.index).sort(), [
    "bodyPrefixChars",
    "maxHeadings",
    "maxPrefixLines",
    "maxTriggerClauses",
  ]);
});

test("keeps defaultLimit below the configured maxLimit", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"search":{"maxLimit":3,"defaultLimit":9}}',
  );
  const config = loadConfig(file, {});
  assert.equal(config.search.maxLimit, 3);
  assert.equal(config.search.defaultLimit, 3);
});

// ---------------------------------------------------------------------------
// Roots and path expansion
// ---------------------------------------------------------------------------

test("expands ~ and resolves relative root paths against the config directory", async (t) => {
  const dir = await makeCase(t);
  const home = path.join(dir, "home");
  withHome(t, home);
  const configDir = path.join(dir, "config");
  const file = await writeConfig(
    configDir,
    `{
      "roots": [{
        "path": "~/skills",
        "label": "central",
        "followSymlinks": false,
        "allowedSymlinkTargets": ["~/targets", "../shared", ""]
      }]
    }`,
  );
  // writeConfig puts the file in the "config" directory itself.
  assert.equal(path.dirname(file), configDir);

  const root = loadConfig(file, {}).roots[0]!;
  assert.equal(root.path, path.join(home, "skills"));
  assert.equal(root.label, "central");
  assert.equal(root.followSymlinks, false);
  assert.deepEqual(root.allowedSymlinkTargets, [
    path.join(home, "targets"),
    path.resolve(dir, "shared"),
  ]);
});

test("resolves relative root paths using path.resolve semantics", async (t) => {
  const dir = await makeCase(t);
  const configDir = path.join(dir, "nested", "conf");
  const file = await writeConfig(configDir, '{"roots":[{"path":"../skills"}]}');
  const root = loadConfig(file, {}).roots[0]!;
  assert.equal(root.path, path.resolve(configDir, "../skills"));
  assert.equal(root.label, "skills");
});

// ---------------------------------------------------------------------------
// exclude / rules / aliases
// ---------------------------------------------------------------------------

test("trims exclude entries but preserves their case", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    '{"roots":[{"path":"skills"}],"exclude":["  Foo  ","bar",""]}',
  );
  const config = loadConfig(file, {});
  assert.deepEqual(config.exclude, ["Foo", "bar"]);
});

test("compares exclude entries case-insensitively", () => {
  assert.equal(isExcluded(["Foo", "bar"], "foo"), true);
  assert.equal(isExcluded(["Foo", "bar"], "BAR"), true);
  assert.equal(isExcluded(["Foo", "bar"], "baz"), false);
});

test("trims rules values and keeps alias groups", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(
    dir,
    `{
      "roots": [{"path": "skills"}],
      "rules": {"zotero-suite": [" zotero ", "文献", ""], "empty": []},
      "aliases": [["文献", "paper"], ["solo"]]
    }`,
  );
  const config = loadConfig(file, {});
  assert.deepEqual(config.rules, {
    "zotero-suite": ["zotero", "文献"],
    empty: [],
  });
  assert.deepEqual(config.aliases, [["文献", "paper"], ["solo"]]);
});

// ---------------------------------------------------------------------------
// Invalid configuration
// ---------------------------------------------------------------------------

test("rejects invalid types and missing roots with CONFIG_ERROR", async (t) => {
  const dir = await makeCase(t);
  const cases = [
    "null",
    "[]",
    '{"roots":[]}',
    '{"roots":{}}',
    '{"roots":[{"path":""}]}',
    '{"roots":[{"path":123}]}',
    '{"roots":[{"path":"x"}],"exclude":[1]}',
    '{"roots":[{"path":"x"}],"search":[]}',
    '{"roots":[{"path":"x"}],"search":{"maxLimit":"15"}}',
    '{"roots":[{"path":"x"}],"search":{"minScore":null}}',
    '{"roots":[{"path":"x"}],"index":{"maxHeadings":true}}',
    '{"roots":[{"path":"x"}],"limits":{"maxSkills":"many"}}',
    '{"roots":[{"path":"x"}],"hint":{"minCoverage":"high"}}',
    '{"roots":[{"path":"x"}],"hint":{"enabled":"yes"}}',
    '{"roots":[{"path":"x"}],"rules":{"a":"b"}}',
    '{"roots":[{"path":"x"}],"aliases":[["a",2]]}',
    '{"roots":[{"path":"x"}],"aliases":"a"}',
    '{"roots":[{"path":"x","followSymlinks":"yes"}]}',
    '{"roots":[{"path":"x","allowedSymlinkTargets":"x"}]}',
    '{"roots":[{"path":"x","label":""}]}',
    '{"roots":[{"path":"x","label":"same"},{"path":"y","label":"same"}]}',
  ];

  for (const [index, content] of cases.entries()) {
    const file = await writeConfig(dir, content, `invalid-${index}.jsonc`);
    assert.throws(
      () => loadConfig(file, {}),
      (err) => isConfigError(err) && err.message.length > 0,
      content,
    );
  }
});

test("wraps malformed JSONC with the file path", async (t) => {
  const dir = await makeCase(t);
  const file = await writeConfig(dir, '{"roots": [{"path": "skills"}]');
  assert.throws(
    () => loadConfig(file, {}),
    (err) => isConfigError(err) && err.message.includes(file),
  );
});
