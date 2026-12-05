import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpServer } from "../src/adapters/http.ts";
import {
  daemonStateFile,
  readDaemonState,
  removeDaemonState,
  startDaemon,
  statusDaemon,
  stopDaemon,
  writeDaemonState,
  type DaemonState,
} from "../src/adapters/daemon.ts";
import type { Catalog } from "../src/core/catalog.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
const FIXTURE_TMP = path.join(os.tmpdir(), "opencode", "skill-router", "daemon");
const TOKEN = "9".repeat(64);

const catalog = {
  async status() {
    return {
      entries: 3,
      scanned: 3,
      indexed: 2,
      excluded: 1,
      symlinks: 0,
      broken: 0,
      conflicts: [],
      diagnostics: [],
      indexMs: 0,
    };
  },
} as unknown as Catalog;

function makeStateDir(name: string): string {
  mkdirSync(FIXTURE_TMP, { recursive: true });
  return mkdtempSync(path.join(FIXTURE_TMP, `${name}-`));
}

function useStateDir(dir: string): () => void {
  const previous = process.env.SKILL_ROUTER_STATE_DIR;
  process.env.SKILL_ROUTER_STATE_DIR = dir;
  return () => {
    if (previous === undefined) delete process.env.SKILL_ROUTER_STATE_DIR;
    else process.env.SKILL_ROUTER_STATE_DIR = previous;
  };
}

function sampleState(port: number, token = TOKEN): DaemonState {
  return {
    pid: process.pid,
    host: "127.0.0.1",
    port,
    token,
    version: PKG.version,
    startedAt: "2026-12-05T00:00:00.000Z",
  };
}

async function closeServer(
  server: import("node:http").Server,
  handler: import("@modelcontextprotocol/server").McpHttpHandler,
): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await handler.close();
}

test("daemon state round-trips through the state file", () => {
  const dir = makeStateDir("state");
  const restore = useStateDir(dir);
  try {
    assert.equal(daemonStateFile(), path.join(dir, "daemon.json"));
    assert.equal(readDaemonState(), null);

    const state = sampleState(47321);
    writeDaemonState(state);
    assert.deepEqual(readDaemonState(), state);
    if (process.platform !== "win32") {
      assert.equal(statSync(daemonStateFile()).mode & 0o777, 0o600);
    }

    removeDaemonState();
    assert.equal(readDaemonState(), null);
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid or malformed daemon state reads as null", () => {
  const dir = makeStateDir("invalid");
  const restore = useStateDir(dir);
  try {
    writeFileSync(daemonStateFile(), "{not json", "utf8");
    assert.equal(readDaemonState(), null);

    writeFileSync(daemonStateFile(), JSON.stringify({ pid: "nope" }), "utf8");
    assert.equal(readDaemonState(), null);
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startDaemon returns an already-running daemon instead of spawning", async () => {
  const dir = makeStateDir("idempotent");
  const restore = useStateDir(dir);
  const { server, handler, listen } = createHttpServer(catalog, { port: 0, controlToken: TOKEN });
  const { port } = await listen();
  try {
    assert.equal(readDaemonState(), null);
    const synthesized = await startDaemon({ host: "127.0.0.1", port });
    assert.equal(synthesized.pid, process.pid);
    assert.equal(synthesized.port, port);
    assert.equal(synthesized.version, PKG.version);
    assert.equal(synthesized.token, "");

    const stored = sampleState(port);
    writeDaemonState(stored);
    assert.deepEqual(await startDaemon({ host: "127.0.0.1", port }), stored);
  } finally {
    await closeServer(server, handler);
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopDaemon uses the control token and does not fall back to a PID kill", async () => {
  let resolveStop: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const { server, handler, listen } = createHttpServer(catalog, {
    port: 0,
    controlToken: TOKEN,
    onStop: () => resolveStop?.(),
  });
  const { port } = await listen();
  try {
    assert.equal(await stopDaemon(sampleState(port, "0".repeat(64))), false);
    const alive = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(alive.status, 200);
    await alive.body?.cancel();

    assert.equal(await stopDaemon(sampleState(port)), true);
    await Promise.race([
      stopped,
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("onStop was not called")), 2000);
        timer.unref();
      }),
    ]);
  } finally {
    await closeServer(server, handler);
  }
});

test("statusDaemon reports health totals and a stopped daemon", async () => {
  const dir = makeStateDir("status");
  const restore = useStateDir(dir);
  const { server, handler, listen } = createHttpServer(catalog, { port: 0, controlToken: TOKEN });
  const { port } = await listen();
  try {
    writeDaemonState(sampleState(port));
    const running = await statusDaemon();
    assert.equal(running.running, true);
    assert.equal(running.pid, process.pid);
    assert.equal(running.host, "127.0.0.1");
    assert.equal(running.port, port);
    assert.equal(running.version, PKG.version);
    assert.equal(running.indexed, 2);

    removeDaemonState();
    assert.deepEqual(await statusDaemon(), { running: false });
  } finally {
    await closeServer(server, handler);
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

function runWithoutConfig(args: string[], home: string, stateDir: string) {
  return spawnSync(process.execPath, [path.join(ROOT, "src", "index.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SKILL_ROUTER_STATE_DIR: stateDir,
      SKILL_ROUTER_CONFIG: "",
      PLUGIN_DATA: "",
    },
  });
}

test("daemon status and stop work without a skill-router config", () => {
  const home = makeStateDir("noconfig-home");
  const stateDir = makeStateDir("noconfig-state");
  try {
    for (const sub of ["status", "stop"]) {
      const result = runWithoutConfig(["daemon", sub], home, stateDir);
      assert.equal(result.status, 0, `${sub}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), { running: false }, sub);
    }

    writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify(sampleState(1)),
      "utf8",
    );
    const stale = runWithoutConfig(["daemon", "status"], home, stateDir);
    assert.equal(stale.status, 0, stale.stderr);
    assert.deepEqual(JSON.parse(stale.stdout), {
      running: false,
      pid: process.pid,
      host: "127.0.0.1",
      port: 1,
      version: PKG.version,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
