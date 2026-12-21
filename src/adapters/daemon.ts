import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47321;
const HEALTH_TIMEOUT_MS = 1000;
const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Persisted daemon identity. The token authorizes `/control/stop`. */
export interface DaemonState {
  pid: number;
  host: string;
  port: number;
  token: string;
  version: string;
  startedAt: string;
}

/** The subset of `/health` the daemon helpers consume. */
export interface Health {
  ok: boolean;
  service: string;
  version: string;
  pid: number;
  indexed: number;
  entries: number;
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  host?: string;
  port?: number;
  version?: string;
  indexed?: number;
}

export interface DaemonStartOptions {
  host?: string;
  port?: number;
  configPath?: string;
}

/** `~/.config/skill-router`, or `SKILL_ROUTER_STATE_DIR` when set. */
export function daemonStateDir(): string {
  const override = process.env.SKILL_ROUTER_STATE_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".config", "skill-router");
}

export function daemonStateFile(): string {
  return path.join(daemonStateDir(), "daemon.json");
}

export function daemonLogFile(): string {
  return path.join(daemonStateDir(), "daemon.log");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDaemonState(value: unknown): value is DaemonState {
  if (!isRecord(value)) return false;
  return (
    typeof value.pid === "number" &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.host === "string" &&
    value.host.length > 0 &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535 &&
    typeof value.token === "string" &&
    typeof value.version === "string" &&
    typeof value.startedAt === "string"
  );
}

function isHealth(value: unknown): value is Health {
  if (!isRecord(value)) return false;
  return (
    value.ok === true &&
    value.service === "skill-router" &&
    typeof value.version === "string" &&
    typeof value.pid === "number" &&
    typeof value.indexed === "number" &&
    typeof value.entries === "number"
  );
}

export function readDaemonState(): DaemonState | null {
  let text: string;
  try {
    text = fs.readFileSync(daemonStateFile(), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isDaemonState(parsed) ? parsed : null;
}

/** Write `daemon.json` atomically (same-directory temp file + rename, mode 0600). */
export function writeDaemonState(state: DaemonState): void {
  const file = daemonStateFile();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows ignores POSIX modes; the write already used 0600 where supported.
    }
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

/**
 * Remove the state file. With `expectedPid`, only remove it when the file still
 * describes that process, so a shutting-down daemon cannot delete a newer one.
 */
export function removeDaemonState(expectedPid?: number): boolean {
  if (expectedPid !== undefined) {
    const state = readDaemonState();
    if (state === null || state.pid !== expectedPid) return false;
  }
  try {
    fs.rmSync(daemonStateFile(), { force: true });
    return true;
  } catch {
    return false;
  }
}

function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

function normalizeLoopbackHost(host: string): string {
  const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const lower = normalized.toLowerCase();
  if (!LOOPBACK_HOSTS.has(lower)) {
    throw new Error(`host must be a loopback address (127.0.0.1, ::1, localhost): ${host}`);
  }
  return lower;
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
}

/** Probe `/health` with a short timeout; any failure reads as "not running". */
export async function health(host: string, port: number): Promise<Health | null> {
  const url = `http://${formatHostForUrl(host)}:${port}/health`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body: unknown = await response.json();
    return isHealth(body) ? body : null;
  } catch {
    return null;
  }
}

/** POST `/control/stop` with the stored bearer token. No PID-kill fallback. */
export async function stopDaemon(state: DaemonState): Promise<boolean> {
  const url = `http://${formatHostForUrl(state.host)}:${state.port}/control/stop`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${state.token}` },
      signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    return response.status === 202;
  } catch {
    return false;
  }
}

/** Poll until `/health` stops answering, up to `timeoutMs`. */
export async function waitForDaemonStop(
  state: DaemonState,
  timeoutMs = STOP_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await health(state.host, state.port)) === null) return true;
    await delay(100);
  } while (Date.now() < deadline);
  return (await health(state.host, state.port)) === null;
}

/**
 * Start a detached daemon (`node src/index.ts serve ...`) unless a skill-router
 * health endpoint already answers. Returns the persisted state once healthy.
 */
export async function startDaemon(options: DaemonStartOptions = {}): Promise<DaemonState> {
  const host = normalizeLoopbackHost(options.host ?? DEFAULT_HOST);
  const port = options.port ?? DEFAULT_PORT;
  assertPort(port);

  // Idempotent: a live daemon described by the state file is returned as-is.
  const existing = readDaemonState();
  if (existing !== null) {
    const live = await health(existing.host, existing.port);
    if (live !== null && live.pid === existing.pid) return existing;
  }

  // A live skill-router on the requested address may not have a state file
  // (for example a directly-run `serve` or a test server).
  const alreadyRunning = await health(host, port);
  if (alreadyRunning !== null) {
    return {
      pid: alreadyRunning.pid,
      host,
      port,
      token: "",
      version: alreadyRunning.version,
      startedAt: new Date().toISOString(),
    };
  }

  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  const args = [entry, "serve"];
  if (options.configPath !== undefined) args.push("--config", options.configPath);
  args.push("--host", host, "--port", String(port));

  const logFile = daemonLogFile();
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, "a");

  let child;
  try {
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }
  let spawnError: Error | undefined;
  let exitCode: number | null = null;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code) => {
    exitCode = code;
  });
  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError !== undefined) throw spawnError;
    if (exitCode !== null) {
      throw new Error(`daemon exited during startup (code ${exitCode})`);
    }

    const state = readDaemonState();
    if (state !== null) {
      const live = await health(state.host, state.port);
      if (live !== null && live.pid === state.pid) return state;
    }
    await delay(100);
  }

  try {
    child.kill();
  } catch {
    // The child already exited.
  }
  throw new Error(`daemon did not become healthy within ${START_TIMEOUT_MS / 1000} seconds`);
}

export async function restartDaemon(options: DaemonStartOptions = {}): Promise<DaemonState> {
  const state = readDaemonState();
  if (state !== null) {
    await stopDaemon(state);
    if (!(await waitForDaemonStop(state))) throw new Error("daemon did not stop");
    removeDaemonState(state.pid);
  }
  return startDaemon(options);
}

/** Compact status for `daemon status`; a stopped daemon is not an error. */
export async function statusDaemon(): Promise<DaemonStatus> {
  const state = readDaemonState();
  if (state === null) return { running: false };

  const live = await health(state.host, state.port);
  if (live === null) {
    return {
      running: false,
      pid: state.pid,
      host: state.host,
      port: state.port,
      version: state.version,
    };
  }
  return {
    running: true,
    pid: live.pid,
    host: state.host,
    port: state.port,
    version: live.version,
    indexed: live.indexed,
  };
}

export interface DaemonCommandOptions {
  /** Explicit `--config` path handed to a spawned `serve`; status/stop ignore it. */
  configPath?: string;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function takeOption(args: string[], names: string[]): string | undefined {
  for (const name of names) {
    const index = args.indexOf(name);
    if (index < 0) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new Error(`${name} requires a value`);
    }
    args.splice(index, 2);
    return value;
  }
  return undefined;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PORT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
  return Number(raw);
}

/** `daemon start` output: identity without the control token. */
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

/**
 * `skill-router daemon start|stop|status|restart`. Dispatched before config
 * loading; only a spawned `serve` needs the config path.
 */
export async function runDaemonCommand(
  argv: string[],
  options: DaemonCommandOptions = {},
): Promise<number> {
  const args = [...argv];
  const sub = args.shift();
  if (sub !== "start" && sub !== "stop" && sub !== "status" && sub !== "restart") {
    throw new Error("daemon requires a subcommand: start, stop, status, restart");
  }

  const host = takeOption(args, ["--host"]) ?? DEFAULT_HOST;
  const port = parsePort(takeOption(args, ["--port"]));

  if (sub === "status") {
    writeJson(await statusDaemon());
    return 0;
  }

  if (sub === "stop") {
    const state = readDaemonState();
    if (state === null) {
      writeJson({ running: false });
      return 0;
    }
    await stopDaemon(state);
    if (!(await waitForDaemonStop(state))) throw new Error("daemon did not stop");
    removeDaemonState(state.pid);
    writeJson({ running: false });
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

  writeJson(publicDaemonState(await startDaemon({ host, port, configPath: options.configPath })));
  return 0;
}
