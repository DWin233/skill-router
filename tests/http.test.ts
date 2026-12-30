import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpServer, runHttp } from "../src/adapters/http.ts";
import {
  daemonStateFile,
  health,
  readDaemonState,
  stopDaemon,
  type DaemonState,
} from "../src/adapters/daemon.ts";
import { CatalogError } from "../src/core/catalog.ts";
import type { Catalog } from "../src/core/catalog.ts";
import {
  LOCATE_INPUT_SCHEMA,
  LOCATE_TOOL,
  SEARCH_INPUT_SCHEMA,
  SEARCH_TOOL,
} from "../src/toolset.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
const HTTP_FIXTURE_TMP = path.join(os.tmpdir(), "opencode", "skill-router", "http");

function makeStateDir(name: string): string {
  mkdirSync(HTTP_FIXTURE_TMP, { recursive: true });
  return mkdtempSync(path.join(HTTP_FIXTURE_TMP, `${name}-`));
}

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
}

const MODERN = "2026-07-28";
const META_PROTOCOL = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const JSON_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

/** Minimal catalog: the tool contract itself is covered by tests/mcp.test.ts. */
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
  async search(query: string) {
    if (query === "   ") throw new CatalogError("INVALID_QUERY", "query must not be blank");
    return {
      totalIndexed: 2,
      returned: 1,
      results: [
        {
          id: "demo",
          name: "demo",
          description: "demo summary",
          path: "C:/skills/demo/SKILL.md",
          domain: "general",
          sizeBytes: 10,
          score: 5,
        },
      ],
    };
  },
  async locate(id: string) {
    if (id !== "demo") throw new CatalogError("SKILL_NOT_FOUND", `skill not found: ${id}`);
    return {
      id: "demo",
      name: "demo",
      description: "demo description",
      path: "C:/skills/demo/SKILL.md",
      baseDir: "C:/skills/demo",
      sizeBytes: 10,
      topLevelDirs: ["references"],
      domain: "general",
      root: "central",
    };
  },
} as unknown as Catalog;

interface RunningServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

async function start(): Promise<RunningServer> {
  const { server, handler, listen } = createHttpServer(catalog, { port: 0 });
  const { port } = await listen();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.close();
    },
  };
}

async function postMcp(
  url: string,
  message: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: { ...JSON_HEADERS, ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });
}

/** Read a JSON-RPC reply from either a plain JSON body or an SSE stream. */
async function readRpc(response: Response): Promise<any> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const messages = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice("data:".length).trim()));
    assert.ok(messages.length > 0, `no SSE data frames: ${text.slice(0, 200)}`);
    return messages[messages.length - 1];
  }
  return JSON.parse(text);
}

function rawRequest(
  port: number,
  options: { method: string; path: string; headers: Record<string, string> },
): Promise<{ status: number | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: options.method, path: options.path, headers: options.headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function modernMeta(version = MODERN): Record<string, unknown> {
  return {
    [META_PROTOCOL]: version,
    [META_CLIENT_CAPS]: {},
    [META_CLIENT_INFO]: { name: "http-test", version: "1.0.0" },
  };
}

/** SEP-2243: the 2026-07-28 HTTP path requires these headers to match the body. */
function modernHeaders(method: string): Record<string, string> {
  return { "mcp-protocol-version": MODERN, "mcp-method": method };
}

test("GET /health returns counts without paths or diagnostics", async () => {
  const server = await start();
  try {
    const response = await fetch(`${server.url}/health`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [
      "entries",
      "indexed",
      "ok",
      "pid",
      "service",
      "version",
    ]);
    assert.equal(body.ok, true);
    assert.equal(body.service, "skill-router");
    assert.equal(body.version, PKG.version);
    assert.equal(body.pid, process.pid);
    assert.equal(body.indexed, 2);
    assert.equal(body.entries, 3);
  } finally {
    await server.close();
  }
});

test("POST /mcp serves the legacy initialize/list/call flow statelessly", async () => {
  const server = await start();
  try {
    const init = await postMcp(server.url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "http-test", version: "1.0.0" },
      },
    });
    assert.equal(init.status, 200);
    const initRpc = await readRpc(init);
    assert.equal(initRpc.result.protocolVersion, "2025-11-25");
    assert.equal(initRpc.result.serverInfo.name, "skill-router");

    const notified = await postMcp(server.url, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notified.status, 202);

    const list = await postMcp(server.url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listRpc = await readRpc(list);
    assert.equal(listRpc.result.tools.length, 2);
    assert.equal(listRpc.result.resultType, undefined);

    const search = await postMcp(server.url, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_skills", arguments: { query: "demo" } },
    });
    const searchRpc = await readRpc(search);
    const searchPayload = JSON.parse(searchRpc.result.content[0].text);
    assert.equal(searchPayload.results[0].id, "demo");
    assert.equal(searchPayload.results[0].path, "C:/skills/demo/SKILL.md");
    assert.equal("body" in searchPayload.results[0], false);

    const locate = await postMcp(server.url, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "locate_skill", arguments: { id: "demo" } },
    });
    const locateRpc = await readRpc(locate);
    const locatePayload = JSON.parse(locateRpc.result.content[0].text);
    assert.equal(locatePayload.baseDir, "C:/skills/demo");
    assert.equal("body" in locatePayload, false);
  } finally {
    await server.close();
  }
});

test("POST /mcp serves the modern 2026-07-28 envelope", async () => {
  const server = await start();
  try {
    const discover = await postMcp(
      server.url,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "server/discover",
        params: { _meta: modernMeta() },
      },
      modernHeaders("server/discover"),
    );
    assert.equal(discover.status, 200);
    const discoverRpc = await readRpc(discover);
    assert.equal(discoverRpc.result.resultType, "complete");
    assert.deepEqual(discoverRpc.result.supportedVersions, [MODERN]);
    assert.equal(discoverRpc.result._meta[META_SERVER_INFO].name, "skill-router");

    const list = await postMcp(
      server.url,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/list",
        params: { _meta: modernMeta() },
      },
      modernHeaders("tools/list"),
    );
    assert.equal(list.status, 200);
    const listRpc = await readRpc(list);
    assert.equal(listRpc.result.resultType, "complete");
    assert.deepEqual(
      listRpc.result.tools.map((tool: { name: string }) => tool.name).sort(),
      ["locate_skill", "search_skills"],
    );
  } finally {
    await server.close();
  }
});

test("a disallowed Host header is rejected", async () => {
  const server = await start();
  try {
    const response = await rawRequest(server.port, {
      method: "GET",
      path: "/health",
      headers: { Host: "evil.example" },
    });
    assert.notEqual(response.status, 200);
    assert.ok((response.status ?? 0) >= 400, `status ${response.status}`);
  } finally {
    await server.close();
  }
});

test("a disallowed Origin header is rejected", async () => {
  const server = await start();
  try {
    const response = await rawRequest(server.port, {
      method: "GET",
      path: "/health",
      headers: { Host: `127.0.0.1:${server.port}`, Origin: "http://evil.example" },
    });
    assert.notEqual(response.status, 200);
    assert.ok((response.status ?? 0) >= 400, `status ${response.status}`);
  } finally {
    await server.close();
  }
});

test("an unknown path returns 404", async () => {
  const server = await start();
  try {
    const response = await fetch(`${server.url}/nope`);
    assert.equal(response.status, 404);
    await response.body?.cancel();
  } finally {
    await server.close();
  }
});

test("a body over 1 MiB is rejected with 413", async () => {
  const server = await start();
  try {
    const response = await postMcp(server.url, "x".repeat(1024 * 1024 + 1024));
    assert.equal(response.status, 413);
    await response.body?.cancel();
  } finally {
    await server.close();
  }
});

test("malformed JSON is rejected without crashing the server", async () => {
  const server = await start();
  try {
    const response = await postMcp(server.url, "{not json");
    assert.notEqual(response.status, 200);
    await response.body?.cancel();

    const health = await fetch(`${server.url}/health`);
    assert.equal(health.status, 200);
    await health.body?.cancel();
  } finally {
    await server.close();
  }
});

test("tools/list schemas match the shared contract exactly", async () => {
  const server = await start();
  try {
    const list = await postMcp(server.url, { jsonrpc: "2.0", id: 20, method: "tools/list" });
    const listRpc = await readRpc(list);
    const byName = new Map<string, any>(
      listRpc.result.tools.map((tool: any) => [tool.name as string, tool]),
    );

    for (const { shared, schema } of [
      { shared: SEARCH_TOOL, schema: SEARCH_INPUT_SCHEMA },
      { shared: LOCATE_TOOL, schema: LOCATE_INPUT_SCHEMA },
    ]) {
      const tool = byName.get(shared.name);
      assert.ok(tool, `missing tool ${shared.name}`);
      assert.deepEqual(tool.inputSchema, schema, `${shared.name} input schema`);
      assert.equal(tool.description, shared.description);
      assert.deepEqual(tool.annotations, shared.annotations);
    }
  } finally {
    await server.close();
  }
});

test("two sequential tool calls need no session (stateless)", async () => {
  const server = await start();
  try {
    for (let i = 0; i < 2; i++) {
      const response = await postMcp(server.url, {
        jsonrpc: "2.0",
        id: 30 + i,
        method: "tools/call",
        params: { name: "search_skills", arguments: { query: "demo" } },
      });
      assert.equal(response.status, 200);
      const rpc = await readRpc(response);
      assert.equal(rpc.error, undefined);
      assert.equal(JSON.parse(rpc.result.content[0].text).results[0].id, "demo");
    }
  } finally {
    await server.close();
  }
});

test("POST /control/stop rejects a missing or wrong token", async () => {
  const token = "a".repeat(64);
  const { server, handler, listen } = createHttpServer(catalog, { port: 0, controlToken: token });
  const { port } = await listen();
  const url = `http://127.0.0.1:${port}`;
  try {
    const missing = await fetch(`${url}/control/stop`, { method: "POST" });
    assert.equal(missing.status, 401);
    assert.equal(await missing.text(), "unauthorized");

    const wrong = await fetch(`${url}/control/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${"b".repeat(64)}` },
    });
    assert.equal(wrong.status, 401);
    assert.equal(await wrong.text(), "unauthorized");

    const alive = await fetch(`${url}/health`);
    assert.equal(alive.status, 200);
    await alive.body?.cancel();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handler.close();
  }
});

test("POST /control/stop accepts the bearer token and calls onStop", async () => {
  const token = "c".repeat(64);
  let resolveStop: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const { server, handler, listen } = createHttpServer(catalog, {
    port: 0,
    controlToken: token,
    onStop: () => resolveStop?.(),
  });
  const { port } = await listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/control/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "stopping");
    await Promise.race([stopped, rejectAfter(2000, "onStop was not called")]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handler.close();
  }
});

test("control stop rejects non-POST methods with 405", async () => {
  const token = "e".repeat(64);
  const { server, handler, listen } = createHttpServer(catalog, { port: 0, controlToken: token });
  const { port } = await listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/control/stop`);
    assert.equal(response.status, 405);
    await response.body?.cancel();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handler.close();
  }
});

test("runHttp writes daemon state and removes it after a control stop", async () => {
  const dir = makeStateDir("run");
  const previous = process.env.SKILL_ROUTER_STATE_DIR;
  process.env.SKILL_ROUTER_STATE_DIR = dir;
  const token = "f".repeat(64);
  const run = runHttp(catalog, { port: 0, controlToken: token });
  try {
    let state: DaemonState | null = null;
    for (let i = 0; i < 200 && state === null; i++) {
      state = readDaemonState();
      if (state === null) await delay(25);
    }
    if (state === null) assert.fail("daemon state was not written");
    assert.equal(daemonStateFile(), path.join(dir, "daemon.json"));
    assert.equal(state.pid, process.pid);
    assert.equal(state.token, token);
    assert.equal(state.version, PKG.version);
    assert.ok(state.port > 0);
    assert.ok(await health(state.host, state.port));

    assert.equal(await stopDaemon(state), true);
    await Promise.race([run, rejectAfter(5000, "runHttp did not resolve after control stop")]);
    assert.equal(readDaemonState(), null);
  } finally {
    const state = readDaemonState();
    if (state) await stopDaemon(state);
    await Promise.race([run.catch(() => undefined), delay(3000)]);
    if (previous === undefined) delete process.env.SKILL_ROUTER_STATE_DIR;
    else process.env.SKILL_ROUTER_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
