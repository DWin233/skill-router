import fs from "node:fs";
import path from "node:path";
import { Catalog, CatalogError } from "../core/catalog.ts";
import { isPathInside, safeRealpath } from "../core/security.ts";
import type { Config } from "../core/types.ts";
import { MAX_ID_CHARS, MAX_QUERY_CHARS, formatHintLine } from "../toolset.ts";
import {
  readDaemonState,
  removeDaemonState,
  restartDaemon,
  startDaemon,
  statusDaemon,
  stopDaemon,
  waitForDaemonStop,
  type DaemonState,
} from "./daemon.ts";
import { runMcp } from "./mcp.ts";

/** Hard input caps (argument errors, exit code 1). */
const MAX_HINT_CHARS = 8_000;

/** Only these hosts have a documented stdin hook protocol. */
const STDIN_HOOKS = ["codex", "agy"] as const;

/**
 * True when argv is a `hint --stdin-hook <codex|agy>` invocation. Hook failures
 * must fail open: Codex treats exit code 2 with stderr as a prompt-blocking
 * error. The subcommand check keeps `search --stdin-hook ...` from silently
 * swallowing genuine argument errors.
 */
export function isHookInvocation(argv: string[]): boolean {
  const flagValues = new Set(["--config", "-k", "--limit", "--root"]);
  const positional: string[] = [];
  let stdinHook: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--stdin-hook") {
      stdinHook = argv[i + 1];
      i++; // skip the flag's value
      continue;
    }
    if (flagValues.has(arg)) {
      i++; // skip the flag's value
      continue;
    }
    if (!arg.startsWith("-")) positional.push(arg);
  }
  if (positional[0] !== "hint") return false;
  return stdinHook !== undefined && (STDIN_HOOKS as readonly string[]).includes(stdinHook);
}

function out(value: string): void {
  process.stdout.write(value.endsWith("\n") ? value : `${value}\n`);
}

function json(value: unknown): void {
  out(JSON.stringify(value));
}

/** Removes a value-taking flag from anywhere in argv and returns its value. */
function takeFlag(args: string[], names: string[]): string | undefined {
  for (const name of names) {
    const i = args.indexOf(name);
    if (i < 0) continue;
    const value = args[i + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`${name} requires a value`);
    }
    args.splice(i, 2);
    return value;
  }
  return undefined;
}

/** Removes a boolean flag from anywhere in argv. */
function takeBoolean(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

/** First positional token: flags (and flag values) are parsed out first. */
function firstPositional(args: string[]): string | undefined {
  return args.find((arg) => !arg.startsWith("-"));
}

function charLength(value: string): number {
  return [...value].length;
}

const MAX_HOOK_STDIN_CHARS = 64 * 1024;

/** Bounded read: a pasted prompt must not grow memory without limit. */
function readStdin(maxChars = MAX_HOOK_STDIN_CHARS): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (data.length >= maxChars) return;
      data += chunk;
      if (data.length > maxChars) data = data.slice(0, maxChars);
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function hookPrompt(raw: string): { text: string; invocationNum?: number } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const text =
      (typeof parsed.lastUserInput === "string" && parsed.lastUserInput) ||
      (typeof parsed.prompt === "string" && parsed.prompt) ||
      (typeof parsed.user_prompt === "string" && parsed.user_prompt) ||
      (typeof parsed.text === "string" && parsed.text) ||
      "";
    const invocationNum = typeof parsed.invocationNum === "number" ? parsed.invocationNum : undefined;
    return { text, invocationNum };
  } catch {
    return { text: raw.trim() };
  }
}

/**
 * Host hook contracts verified against Codex 0.169.0 and Agy 1.5.24 (2026-12):
 * - Codex `UserPromptSubmit` accepts `hookSpecificOutput.additionalContext`.
 *   A bare line starting with `[` is read as JSON, fails to parse, and the hook
 *   is treated as failed, so the Codex path must always emit an object.
 * - Agy `PreInvocation` expects `injectSteps[].systemMessage.systemMessage`;
 *   `invocationNum` is 0-based, so the first user turn carries 0.
 */
function hookPayload(host: "codex" | "agy", hits: Awaited<ReturnType<Catalog["hint"]>>): string | null {
  const line = formatHintLine(hits);
  if (host === "agy") {
    return JSON.stringify({
      injectSteps: line ? [{ systemMessage: { systemMessage: line } }] : [],
    });
  }
  if (!line) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: line,
    },
  });
}

/** Hint JSON carries exactly id/summary/path/score/coverage. */
function hintJson(hits: Awaited<ReturnType<Catalog["hint"]>>) {
  return {
    hits: hits.map((h) => ({
      id: h.id,
      summary: h.summary,
      path: h.path,
      score: h.score,
      coverage: h.coverage,
    })),
  };
}

type ProbeStatus = "ok" | "denied" | "missing";

/** ENOENT/ENOTDIR are missing; EACCES/EPERM are denied. */
function probeErrorStatus(error: unknown): ProbeStatus {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "denied";
  return "missing";
}

/**
 * Probe one configured root/target without mutating it.
 * - missing: directory absent (ENOENT/ENOTDIR) or no accessible SKILL.md sample
 * - denied:  EACCES/EPERM on stat/readdir/read
 * - ok:      directory readable; if a first-level SKILL.md exists, a 1-byte read works
 * Symlinked samples may only resolve inside the configured root/target bases.
 */
function findSkillSample(
  dir: string,
  allowedBases: string[],
  depth: number,
  maxDepth: number,
  seen: Set<string>,
): string | null {
  if (depth > maxDepth) return null;
  const key = dir.toLowerCase();
  if (seen.has(key)) return null;
  seen.add(key);

  const direct = path.join(dir, "SKILL.md");
  try {
    if (!fs.lstatSync(direct).isDirectory()) return direct;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const de of entries) {
    if (de.name.startsWith(".")) continue;
    if (!de.isDirectory() && !de.isSymbolicLink()) continue;
    const child = path.join(dir, de.name);
    if (de.isSymbolicLink()) {
      const real = safeRealpath(child);
      if (real === null) continue;
      if (!allowedBases.some((base) => isPathInside(base, real))) continue;
      try {
        if (!fs.statSync(real).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    const sample = findSkillSample(child, allowedBases, depth + 1, maxDepth, seen);
    if (sample) return sample;
  }
  return null;
}

function probeDirectory(dir: string, allowedBases: string[], maxDepth: number): ProbeStatus {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(dir);
  } catch (error) {
    return probeErrorStatus(error);
  }
  if (!stats.isDirectory()) return "missing";

  let sample: string | null;
  try {
    sample = findSkillSample(dir, allowedBases, 0, maxDepth, new Set());
  } catch (error) {
    return probeErrorStatus(error);
  }
  if (sample === null) return "ok";

  let sampleStats: fs.Stats;
  try {
    sampleStats = fs.lstatSync(sample);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "ok";
    return probeErrorStatus(error);
  }
  if (sampleStats.isDirectory()) return "missing";

  let readPath = sample;
  if (sampleStats.isSymbolicLink()) {
    const real = safeRealpath(sample);
    if (real === null) return "missing";
    if (!allowedBases.some((base) => isPathInside(base, real))) return "missing";
    try {
      if (!fs.statSync(real).isFile()) return "missing";
    } catch (error) {
      return probeErrorStatus(error);
    }
    readPath = real;
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(readPath, "r");
    const buffer = Buffer.alloc(1);
    fs.readSync(fd, buffer, 0, 1, 0);
    return "ok";
  } catch (error) {
    return probeErrorStatus(error);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing a probe handle is best-effort; the status is already decided.
      }
    }
  }
}

async function checkHosts(config: Config): Promise<void> {
  const rows: Array<{ label: string; path: string; status: ProbeStatus }> = [];
  for (const root of config.roots) {
    const rootReal = safeRealpath(root.path) ?? root.path;
    const targetReals = root.allowedSymlinkTargets
      .map((target) => safeRealpath(target))
      .filter((target): target is string => target !== null);
    // The configured root and its allowed targets are the only authorized bases.
    const allowedBases = [rootReal, ...targetReals];

    rows.push({ label: root.label, path: root.path, status: probeDirectory(root.path, allowedBases, config.limits.maxDepth) });

    root.allowedSymlinkTargets.forEach((target, index) => {
      const real = safeRealpath(target);
      // Probe the original path when realpath failed so EACCES stays "denied"
      // instead of being collapsed into "missing" by safeRealpath's null.
      const probePath = real ?? target;
      const bases = real === null ? [target, ...allowedBases] : allowedBases;
      rows.push({
        // Unique label per target so multi-root configs stay distinguishable.
        label: `symlink-target:${root.label}:${index + 1}`,
        path: probePath,
        status: probeDirectory(probePath, bases, config.limits.maxDepth),
      });
    });
  }
  json(rows);
}

/** Daemon start output: identity without the control token. */
function publicDaemonState(state: DaemonState) {
  return {
    running: true,
    pid: state.pid,
    host: state.host,
    port: state.port,
    version: state.version,
    startedAt: state.startedAt,
  };
}

export async function runCli(argv: string[], catalog: Catalog, config: Config): Promise<number> {
  const args = [...argv];
  const command = args.shift() ?? "mcp";
  if (command === "mcp") {
    await runMcp(catalog);
    return 0;
  }
  if (command === "daemon") {
    const sub = args.shift();
    if (sub !== "start" && sub !== "stop" && sub !== "status" && sub !== "restart") {
      throw new Error("daemon requires a subcommand: start, stop, status, restart");
    }
    const host = takeFlag(args, ["--host"]) ?? "127.0.0.1";
    const portRaw = takeFlag(args, ["--port"]);
    let port = 47321;
    if (portRaw !== undefined) {
      if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
        throw new Error("port must be an integer between 1 and 65535");
      }
      port = Number(portRaw);
    }

    if (sub === "status") {
      json(await statusDaemon());
      return 0;
    }

    if (sub === "stop") {
      const state = readDaemonState();
      if (state === null) {
        json({ running: false });
        return 0;
      }
      await stopDaemon(state);
      if (!(await waitForDaemonStop(state))) throw new Error("daemon did not stop");
      removeDaemonState(state.pid);
      json({ running: false });
      return 0;
    }

    if (sub === "restart") {
      const state = readDaemonState();
      if (state !== null) {
        await stopDaemon(state);
        if (!(await waitForDaemonStop(state))) throw new Error("daemon did not stop");
        removeDaemonState(state.pid);
      }
    }

    json(publicDaemonState(await startDaemon({ host, port, configPath: config.configPath })));
    return 0;
  }
  const wantJson = takeBoolean(args, "--json");

  if (command === "search") {
    const limitRaw = takeFlag(args, ["-k", "--limit"]);
    const root = takeFlag(args, ["--root"]);
    const query = firstPositional(args);
    if (query === undefined) throw new Error("search requires a query");
    if (charLength(query) > MAX_QUERY_CHARS) {
      throw new Error(`search query exceeds ${MAX_QUERY_CHARS} characters`);
    }
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0)) {
      throw new Error("limit must be a positive integer");
    }
    const response = await catalog.search(query, {
      ...(limit !== undefined ? { limit } : {}),
      ...(root !== undefined ? { root } : {}),
    });
    if (wantJson) json(response);
    else {
      for (const hit of response.results) {
        out(`${hit.score.toFixed(2)}\t${hit.id}\t${hit.summary}\n\t${hit.path}`);
      }
    }
    return 0;
  }

  if (command === "locate") {
    const id = firstPositional(args);
    if (id === undefined) throw new Error("locate requires an id");
    if (charLength(id) > MAX_ID_CHARS) {
      throw new Error(`locate id exceeds ${MAX_ID_CHARS} characters`);
    }
    const location = await catalog.locate(id);
    if (wantJson) json(location);
    else {
      out(`${location.id}  ${location.version ?? ""}`);
      out(location.description);
      out(`path: ${location.path}`);
      out(`realPath: ${location.realPath ?? "(same)"}`);
      out(`baseDir: ${location.baseDir}`);
      out(`topLevelDirs: ${location.topLevelDirs.join(", ")}`);
    }
    return 0;
  }

  if (command === "hint") {
    const stdinHook = takeFlag(args, ["--stdin-hook"]);
    if (stdinHook !== undefined && !(STDIN_HOOKS as readonly string[]).includes(stdinHook)) {
      throw new Error(`--stdin-hook must be one of: ${STDIN_HOOKS.join(", ")}`);
    }
    const positional = firstPositional(args);
    let text = positional ?? "";
    if (stdinHook === undefined && positional === undefined) {
      throw new Error("hint requires text or --stdin-hook");
    }
    let invocationNum: number | undefined;
    if (stdinHook !== undefined) {
      const parsed = hookPrompt(await readStdin());
      text = parsed.text;
      invocationNum = parsed.invocationNum;
    }
    if (stdinHook === "agy" && invocationNum !== 0) {
      json({ injectSteps: [] });
      return 0;
    }
    // Agy must always receive valid JSON, even for an over-limit prompt.
    if (stdinHook === "agy" && charLength(text) > MAX_HINT_CHARS) {
      json({ injectSteps: [] });
      return 0;
    }
    if (charLength(text) > MAX_HINT_CHARS) {
      throw new Error(`hint text exceeds ${MAX_HINT_CHARS} characters`);
    }
    const hits = await catalog.hint(text);
    if (stdinHook !== undefined) {
      const payload = hookPayload(stdinHook as "codex" | "agy", hits);
      if (payload !== null) out(payload);
      return 0;
    }
    if (wantJson) json(hintJson(hits));
    else {
      const line = formatHintLine(hits);
      if (line) out(line);
    }
    return 0;
  }

  if (command === "status") {
    if (args.includes("--check-hosts")) {
      await checkHosts(config);
      return 0;
    }
    const report = await catalog.status();
    if (wantJson) json(report);
    else {
      out(`entries=${report.entries} scanned=${report.scanned} indexed=${report.indexed} excluded=${report.excluded}`);
      out(`symlinks=${report.symlinks} broken=${report.broken} indexMs=${report.indexMs}`);
      out(`diagnostics=${report.diagnostics.length} conflicts=${report.conflicts.length}`);
      for (const d of report.diagnostics) out(`[${d.code}] ${d.path} ${d.message}`);
    }
    return 0;
  }

  throw new Error(`unknown command: ${command}`);
}

export interface RunCliOptions {
  /** Host hooks must never fail the caller's turn; suppress diagnostics and exit 0. */
  failOpen?: boolean;
}

export async function runCliSafe(
  argv: string[],
  catalog: Catalog,
  config: Config,
  options: RunCliOptions = {},
): Promise<number> {
  try {
    return await runCli(argv, catalog, config);
  } catch (error) {
    if (options.failOpen) {
      process.exitCode = 0;
      return 0;
    }
    if (error instanceof CatalogError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 2;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
