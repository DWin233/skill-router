import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runMcp } from "../src/adapters/mcp.ts";
import type { Catalog } from "../src/core/catalog.ts";
import {
  LOCATE_INPUT_SCHEMA,
  LOCATE_TOOL,
  SEARCH_INPUT_SCHEMA,
  SEARCH_TOOL,
} from "../src/toolset.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "mcp-server.ts");
const PKG = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };

type Message = Record<string, any>;

interface Rpc {
  child: ChildProcessWithoutNullStreams;
  request(method: string, params?: unknown): Promise<Message>;
  notify(method: string, params?: unknown): void;
  send(method: string, id: unknown, params?: unknown): void;
  raw(line: string): void;
  chunk(text: string): void;
  waitFor(predicate: (message: Message) => boolean, timeoutMs?: number): Promise<Message>;
  nextMessage(timeoutMs?: number): Promise<Message>;
  messages: Message[];
  clearMessages(): void;
  stderr(): string;
  end(): void;
  waitExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): void;
}

function start(): Rpc {
  const child = spawn(process.execPath, [FIXTURE], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 1;
  let stderrText = "";
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const pending = new Map<number, { method: string; resolve: (value: Message) => void; reject: (error: Error) => void }>();
  const waiters: Array<{
    predicate: (message: Message) => boolean;
    resolve: (value: Message) => void;
    reject: (error: Error) => void;
  }> = [];
  const unconsumed: Message[] = [];
  const messages: Message[] = [];

  const failAll = (error: Error): void => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        let message: Message;
        try {
          message = JSON.parse(line) as Message;
        } catch {
          failAll(new Error(`invalid JSON on stdout: ${line.slice(0, 200)}`));
          index = buffer.indexOf("\n");
          continue;
        }
        messages.push(message);
        const key = message.id;
        if ((typeof key === "number" || typeof key === "string") && pending.has(key as number)) {
          const entry = pending.get(key as number)!;
          pending.delete(key as number);
          entry.resolve(message);
        } else {
          const waiterIndex = waiters.findIndex((w) => w.predicate(message));
          if (waiterIndex >= 0) {
            const [waiter] = waiters.splice(waiterIndex, 1);
            waiter!.resolve(message);
          } else {
            unconsumed.push(message);
          }
        }
      }
      index = buffer.indexOf("\n");
    }
  });

  child.on("close", (code, signal) => {
    exitInfo = { code, signal };
    failAll(new Error(`server exited (code=${String(code)})${stderrText ? `: ${stderrText}` : ""}`));
  });

  return {
    child,
    messages,
    request(method, params) {
      const id = nextId++;
      const message = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method}`));
        }, 5000);
        pending.set(id, {
          method,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        child.stdin.write(`${JSON.stringify(message)}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`);
    },
    send(method, id, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    },
    raw(line) {
      child.stdin.write(`${line}\n`);
    },
    chunk(text) {
      child.stdin.write(text);
    },
    waitFor(predicate, timeoutMs = 5000) {
      const existingIndex = unconsumed.findIndex(predicate);
      if (existingIndex >= 0) {
        const [message] = unconsumed.splice(existingIndex, 1);
        return Promise.resolve(message!);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for message")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
    },
    nextMessage(timeoutMs = 5000) {
      const message = unconsumed.shift();
      if (message) return Promise.resolve(message);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for message")), timeoutMs);
        waiters.push({
          predicate: () => true,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
    },
    clearMessages() {
      messages.length = 0;
      unconsumed.length = 0;
    },
    stderr() {
      return stderrText;
    },
    end() {
      child.stdin.end();
    },
    waitExit(timeoutMs = 5000) {
      if (exitInfo) return Promise.resolve(exitInfo);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for exit")), timeoutMs);
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
    },
    close() {
      if (!exitInfo) child.kill();
    },
  };
}

const MODERN = "2026-07-28";
const META_PROTOCOL = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

function initParams(version = "2025-11-25"): Record<string, unknown> {
  return {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  };
}

function modernMeta(version = MODERN): Record<string, unknown> {
  return {
    [META_PROTOCOL]: version,
    [META_CLIENT_CAPS]: {},
    [META_CLIENT_INFO]: { name: "test-client", version: "1.0.0" },
  };
}

async function initialized(rpc: Rpc): Promise<Message> {
  const response = await rpc.request("initialize", initParams());
  rpc.notify("notifications/initialized");
  return response;
}

test("initialize reports package.json version, capabilities, and bounded instructions", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("initialize", initParams("2025-06-18"));
    assert.equal(response.result.protocolVersion, "2025-06-18");
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result.serverInfo.name, "skill-router");
    assert.equal(response.result.serverInfo.version, PKG.version);
    const instructions = response.result.instructions as string;
    assert.ok(instructions.length <= 200, `instructions too long: ${instructions.length}`);
    assert.match(instructions, /skill-router/);
    assert.match(instructions, /search_skills/);
    assert.match(instructions, /locate_skill/);
  } finally {
    rpc.close();
  }
});

test("legacy initialize with top-level protocolVersion 2026-07-28 falls back to 2025-11-25", async () => {
  const rpc = start();
  try {
    // The SDK does not treat a top-level initialize version as a modern claim;
    // an unsupported legacy version negotiates down to the latest legacy revision.
    const response = await rpc.request("initialize", initParams(MODERN));
    assert.equal(response.error, undefined);
    assert.equal(response.result.protocolVersion, "2025-11-25");
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result.serverInfo.name, "skill-router");

    const list = await rpc.request("tools/list");
    assert.equal(list.result.tools.length, 2);
    assert.equal(list.result.resultType, undefined);
  } finally {
    rpc.close();
  }
});

test("server/discover advertises 2026-07-28 without an initialize handshake", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("server/discover", { _meta: modernMeta() });
    assert.equal(response.result.resultType, "complete");
    // Legacy revisions are negotiated via initialize, not advertised here.
    assert.deepEqual(response.result.supportedVersions, [MODERN]);
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
    assert.equal(response.result._meta[META_SERVER_INFO].name, "skill-router");
    assert.equal(response.result._meta[META_SERVER_INFO].version, PKG.version);
    assert.equal(typeof response.result.ttlMs, "number");
    assert.equal(response.result.cacheScope, "private");
    assert.match(response.result.instructions, /search_skills/);
  } finally {
    rpc.close();
  }
});

test("2026-07-28 tools/list and tools/call work statelessly", async () => {
  const rpc = start();
  try {
    const list = await rpc.request("tools/list", { _meta: modernMeta() });
    assert.equal(list.result.resultType, "complete");
    assert.deepEqual(
      list.result.tools.map((tool: { name: string }) => tool.name).sort(),
      ["locate_skill", "search_skills"],
    );
    assert.equal(list.result._meta[META_SERVER_INFO].version, PKG.version);
    assert.equal(typeof list.result.ttlMs, "number");
    assert.equal(list.result.cacheScope, "private");

    const call = await rpc.request("tools/call", {
      name: "search_skills",
      arguments: { query: "demo" },
      _meta: modernMeta(),
    });
    assert.equal(call.result.resultType, "complete");
    assert.equal(call.result.content[0].type, "text");
    assert.equal(call.result._meta[META_SERVER_INFO].name, "skill-router");

    const unknown = await rpc.request("tools/call", {
      name: "no_such_tool",
      arguments: {},
      _meta: modernMeta(),
    });
    assert.equal(unknown.error.code, -32602);
    assert.match(unknown.error.message, /not found/i);
  } finally {
    rpc.close();
  }
});

test("2026-07-28 tool execution errors are complete results with isError", async () => {
  const rpc = start();
  try {
    const call = await rpc.request("tools/call", {
      name: "locate_skill",
      arguments: { id: "missing" },
      _meta: modernMeta(),
    });
    assert.equal(call.result.resultType, "complete");
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /SKILL_NOT_FOUND/);
    assert.equal(call.result._meta[META_SERVER_INFO].name, "skill-router");
  } finally {
    rpc.close();
  }
});

test("2026-07-28 requests missing clientCapabilities are invalid params", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("tools/list", {
      _meta: { [META_PROTOCOL]: MODERN },
    });
    assert.equal(response.error.code, -32602);
    assert.match(response.error.message, /clientCapabilities/);
  } finally {
    rpc.close();
  }
});

test("a modern request for an unsupported version gets -32022 with supportedVersions", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("tools/list", {
      _meta: modernMeta("2025-11-25"),
    });
    assert.equal(response.error.code, -32022);
    assert.equal(response.error.data.requested, "2025-11-25");
    assert.deepEqual(response.error.data.supported, [MODERN]);
  } finally {
    rpc.close();
  }
});

test("2026-07-28 no longer accepts ping", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("ping", { _meta: modernMeta() });
    assert.equal(response.error.code, -32601);
    assert.match(response.error.message, /not found/i);
  } finally {
    rpc.close();
  }
});

test("server/discover without the modern envelope is invalid params", async () => {
  const rpc = start();
  try {
    // Pin the connection modern first; an opening discover without a claim
    // would be classified legacy and answered as an unknown method instead.
    const pinned = await rpc.request("tools/list", { _meta: modernMeta() });
    assert.equal(pinned.result.resultType, "complete");

    const response = await rpc.request("server/discover");
    assert.equal(response.error.code, -32602);
    assert.match(response.error.message, /_meta|envelope/i);
  } finally {
    rpc.close();
  }
});

test("modern _meta on initialize is rejected without mutating legacy state", async () => {
  const rpc = start();
  try {
    const modernInitialize = await rpc.request("initialize", { ...initParams(), _meta: modernMeta() });
    assert.equal(modernInitialize.error.code, -32601);
    assert.match(modernInitialize.error.message, /not found/i);

    const unsupported = await rpc.request("initialize", {
      ...initParams(),
      _meta: modernMeta("2025-11-25"),
    });
    assert.equal(unsupported.error.code, -32022);
    assert.deepEqual(unsupported.error.data.supported, [MODERN]);

    // The connection is pinned modern; a request without the envelope is invalid.
    const list = await rpc.request("tools/list");
    assert.equal(list.error.code, -32602);
    assert.match(list.error.message, /_meta|envelope/i);
  } finally {
    rpc.close();
  }
});

test("non-string and non-number request ids are dropped without a reply", async () => {
  const rpc = start();
  try {
    rpc.send("initialize", null, initParams());
    rpc.send("ping", 99);
    const sentinel = await rpc.nextMessage();
    assert.equal(sentinel.id, 99);
    assert.deepEqual(sentinel.result, {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(rpc.messages.length, 1);
  } finally {
    rpc.close();
  }
});

test("legacy _meta without modern MCP keys stays legacy", async () => {
  const rpc = start();
  try {
    const params = { _meta: { progressToken: "p1" } };
    const before = await rpc.request("tools/list", params);
    assert.equal(before.result.tools.length, 2);
    assert.equal(before.result.resultType, undefined);

    await initialized(rpc);
    const after = await rpc.request("tools/list", params);
    assert.equal(after.result.tools.length, 2);
    assert.equal(after.result.resultType, undefined);
  } finally {
    rpc.close();
  }
});

test("an era is pinned per connection", async () => {
  const modern = start();
  try {
    const discover = await modern.request("server/discover", { _meta: modernMeta() });
    assert.equal(discover.result.resultType, "complete");

    const modernList = await modern.request("tools/list", { _meta: modernMeta() });
    assert.equal(modernList.result.resultType, "complete");

    // A modern-pinned connection does not fall back to the legacy era.
    const legacyList = await modern.request("tools/list");
    assert.equal(legacyList.error.code, -32602);

    const legacyInit = await modern.request("initialize", initParams());
    assert.equal(legacyInit.error.code, -32022);
  } finally {
    modern.close();
  }

  const legacy = start();
  try {
    const opening = await legacy.request("tools/list");
    assert.equal(opening.result.tools.length, 2);
    assert.equal(opening.result.resultType, undefined);

    // A modern-claimed request on a legacy-pinned connection is served with
    // legacy semantics; the claim cannot switch the connection's era.
    const modernAttempt = await legacy.request("tools/list", { _meta: modernMeta() });
    assert.equal(modernAttempt.result.tools.length, 2);
    assert.equal(modernAttempt.result.resultType, undefined);

    const init = await initialized(legacy);
    assert.equal(init.result.protocolVersion, "2025-11-25");
  } finally {
    legacy.close();
  }
});

test("a -32022 discover response still allows legacy initialize fallback", async () => {
  const rpc = start();
  try {
    const discover = await rpc.request("server/discover", { _meta: modernMeta("2027-01-01") });
    assert.equal(discover.error.code, -32022);
    assert.deepEqual(discover.error.data.supported, [MODERN]);
    assert.equal(discover.error.data.requested, "2027-01-01");

    const init = await initialized(rpc);
    assert.equal(init.result.protocolVersion, "2025-11-25");
    const list = await rpc.request("tools/list");
    assert.equal(list.result.tools.length, 2);
  } finally {
    rpc.close();
  }
});

test("modern _meta edges and string ids", async () => {
  const rpc = start();
  try {
    const pinned = await rpc.request("tools/list", { _meta: modernMeta() });
    assert.equal(pinned.result.resultType, "complete");

    const withoutClientInfo = await rpc.request("tools/list", {
      _meta: { [META_PROTOCOL]: MODERN, [META_CLIENT_CAPS]: {} },
    });
    assert.equal(withoutClientInfo.result.resultType, "complete");

    const withoutVersion = await rpc.request("tools/list", {
      _meta: { [META_CLIENT_CAPS]: {} },
    });
    assert.equal(withoutVersion.error.code, -32602);
    assert.match(withoutVersion.error.message, /_meta|envelope|expected string/i);

    // A non-object _meta fails the wire schema and is dropped without a reply.
    rpc.clearMessages();
    rpc.send("tools/list", 8801, { _meta: "bad" });
    rpc.send("tools/list", "string-id", { _meta: modernMeta() });
    const next = await rpc.nextMessage();
    assert.equal(next.id, "string-id");
    assert.equal(next.result.resultType, "complete");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(rpc.messages.length, 1);
  } finally {
    rpc.close();
  }
});

test("unknown versions negotiate down to 2025-11-25", async () => {
  for (const version of ["1999-01-01", "2027-01-01"]) {
    const rpc = start();
    try {
      const response = await rpc.request("initialize", initParams(version));
      assert.equal(response.result.protocolVersion, "2025-11-25");
    } finally {
      rpc.close();
    }
  }
});

test("initialize defaults missing capabilities/clientInfo for legacy clients", async () => {
  const rpc = start();
  try {
    const response = await rpc.request("initialize", { protocolVersion: "2025-11-25" });
    assert.equal(response.error, undefined);
    assert.equal(response.result.protocolVersion, "2025-11-25");
    assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
  } finally {
    rpc.close();
  }
});

test("initialize without a string protocolVersion is rejected", async () => {
  for (const params of [{}, { protocolVersion: 2025 }]) {
    const rpc = start();
    try {
      const response = await rpc.request("initialize", params);
      assert.equal(response.error.code, -32603);
      assert.equal(response.result, undefined);
    } finally {
      rpc.close();
    }
  }
});

test("initialize rejects malformed supplied capabilities/clientInfo", async () => {
  const cases: Array<Record<string, unknown>> = [
    { protocolVersion: "2025-11-25", capabilities: null, clientInfo: { name: "x", version: "1" } },
    { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: 123 },
    { protocolVersion: "2025-11-25", capabilities: null },
  ];
  for (const params of cases) {
    const rpc = start();
    try {
      const response = await rpc.request("initialize", params);
      assert.ok(response.error, `expected rejection for ${JSON.stringify(params)}`);
      assert.equal(response.error.code, -32603);
      assert.equal(response.result, undefined);
    } finally {
      rpc.close();
    }
  }
});

test("every supported version is echoed back", async () => {
  for (const version of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]) {
    const rpc = start();
    try {
      const response = await rpc.request("initialize", initParams(version));
      assert.equal(response.result.protocolVersion, version);
    } finally {
      rpc.close();
    }
  }
});

test("requests before initialize are served (the SDK has no -32002 gate)", async () => {
  const rpc = start();
  try {
    const list = await rpc.request("tools/list");
    assert.equal(list.error, undefined);
    assert.equal(list.result.tools.length, 2);
    assert.equal(list.result.resultType, undefined);

    const ping = await rpc.request("ping");
    assert.deepEqual(ping.result, {});

    const call = await rpc.request("tools/call", {
      name: "search_skills",
      arguments: { query: "demo" },
    });
    assert.equal(JSON.parse(call.result.content[0].text).results[0].id, "demo");
  } finally {
    rpc.close();
  }
});

test("tools/list exposes exactly 2 annotated tools within 1200 chars", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const response = await rpc.request("tools/list");
    assert.equal(response.result.tools.length, 2);
    assert.deepEqual(
      response.result.tools.map((tool: Message) => tool.name),
      ["search_skills", "locate_skill"],
    );
    for (const tool of response.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.openWorldHint, false);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(Array.isArray(tool.inputSchema.required));
    }
    assert.ok(
      JSON.stringify(response.result.tools).length <= 1200,
      `schema too large: ${JSON.stringify(response.result.tools).length}`,
    );
  } finally {
    rpc.close();
  }
});

test("tools/list schemas, descriptions, and annotations match the shared contract", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const response = await rpc.request("tools/list");
    const tools = response.result.tools as Message[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const cases = [
      { shared: SEARCH_TOOL, schema: SEARCH_INPUT_SCHEMA },
      { shared: LOCATE_TOOL, schema: LOCATE_INPUT_SCHEMA },
    ];
    for (const { shared, schema } of cases) {
      const tool = byName.get(shared.name);
      assert.ok(tool, `missing tool ${shared.name}`);
      assert.equal(tool.description, shared.description, `${shared.name} description`);
      assert.deepEqual(tool.annotations, shared.annotations, `${shared.name} annotations`);
      assert.deepEqual(tool.inputSchema, schema, `${shared.name} input schema`);
    }
  } finally {
    rpc.close();
  }
});

test("ping returns an empty result", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const response = await rpc.request("ping");
    assert.deepEqual(response.result, {});
  } finally {
    rpc.close();
  }
});

test("id 0 is echoed correctly", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    rpc.raw(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }));
    const response = await rpc.nextMessage();
    assert.equal(response.id, 0);
    assert.deepEqual(response.result, {});
  } finally {
    rpc.close();
  }
});

test("invalid frames are dropped without a reply; unknown methods use -32601", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();

    rpc.raw("{not json");
    rpc.raw("12345");
    rpc.raw(JSON.stringify({ jsonrpc: "2.0", id: 41 }));
    rpc.raw(JSON.stringify([{ jsonrpc: "2.0", id: 42, method: "ping" }]));
    rpc.send("ping", 9000);
    const sentinel = await rpc.nextMessage();
    assert.equal(sentinel.id, 9000);
    assert.deepEqual(sentinel.result, {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(rpc.messages.length, 1);

    for (const method of ["prompts/list", "resources/list", "voodoo/method"]) {
      const response = await rpc.request(method);
      assert.equal(response.error.code, -32601, method);
    }
  } finally {
    rpc.close();
  }
});

test("tools/call request validation maps to -32602", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const missingName = await rpc.request("tools/call", {});
    assert.equal(missingName.error.code, -32602);

    const nonObjectArgs = await rpc.request("tools/call", { name: "search_skills", arguments: "nope" });
    assert.equal(nonObjectArgs.error.code, -32602);

    // A non-object params value fails the wire schema and is dropped.
    rpc.clearMessages();
    rpc.send("tools/call", 7701, "nope");
    rpc.send("ping", 7702);
    const sentinel = await rpc.nextMessage();
    assert.equal(sentinel.id, 7702);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(rpc.messages.length, 1);

    const unknownTool = await rpc.request("tools/call", { name: "no_such_tool", arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    assert.match(unknownTool.error.message, /not found/i);
    assert.equal(unknownTool.result, undefined);
  } finally {
    rpc.close();
  }
});

test("notifications/initialized and notifications/cancelled produce no response", async () => {
  const rpc = start();
  try {
    await rpc.request("initialize", initParams());
    rpc.clearMessages();
    rpc.notify("notifications/initialized");
    rpc.notify("notifications/cancelled", { requestId: 77, reason: "test" });
    rpc.send("ping", 4242);
    const first = await rpc.nextMessage();
    assert.equal(first.id, 4242);
    assert.deepEqual(first.result, {});
    assert.equal(rpc.messages.length, 1);
  } finally {
    rpc.close();
  }
});

test("search_skills and locate_skill return path-only JSON", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const search = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "demo" } });
    const searchPayload = JSON.parse(search.result.content[0].text);
    assert.equal(searchPayload.results[0].id, "demo");
    assert.equal(searchPayload.results[0].path, "C:/skills/demo/SKILL.md");
    assert.equal("body" in searchPayload.results[0], false);

    const locate = await rpc.request("tools/call", { name: "locate_skill", arguments: { id: "demo" } });
    const locatePayload = JSON.parse(locate.result.content[0].text);
    assert.equal(locatePayload.baseDir, "C:/skills/demo");
    assert.equal("body" in locatePayload, false);
  } finally {
    rpc.close();
  }
});

test("tool business errors are isError results, not protocol errors", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const notFound = await rpc.request("tools/call", { name: "locate_skill", arguments: { id: "missing" } });
    assert.equal(notFound.error, undefined);
    assert.equal(notFound.result.isError, true);
    assert.equal(JSON.parse(notFound.result.content[0].text).code, "SKILL_NOT_FOUND");

    const invalid = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "   " } });
    assert.equal(invalid.result.isError, true);
    assert.equal(JSON.parse(invalid.result.content[0].text).code, "INVALID_QUERY");
  } finally {
    rpc.close();
  }
});

test("response budget: 5 results <= 4000 chars, 15 results <= 8000 chars (full serialized text)", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const five = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "five" } });
    const fiveText = five.result.content[0].text as string;
    assert.equal(JSON.parse(fiveText).results.length, 5);
    assert.ok(fiveText.length > 2000, `5-result payload is ${fiveText.length} chars, must exceed old 2000 budget`);
    assert.ok(fiveText.length <= 4000, `5-result payload is ${fiveText.length} chars`);

    const fifteen = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "fifteen" } });
    const fifteenText = fifteen.result.content[0].text as string;
    assert.equal(JSON.parse(fifteenText).results.length, 15);
    assert.ok(
      fifteenText.length > 4000,
      `15-result payload is ${fifteenText.length} chars, must exceed old 4000 budget`,
    );
    assert.ok(fifteenText.length <= 8000, `15-result payload is ${fifteenText.length} chars`);
  } finally {
    rpc.close();
  }
});

test("100-request burst produces exactly 100 responses with at most 32 in flight", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    const requests = Array.from({ length: 100 }, () =>
      rpc.request("tools/call", { name: "search_skills", arguments: { query: "slow" } }),
    );
    const responses = await Promise.all(requests);
    for (const response of responses) assert.equal(response.result.isError, undefined);
    const ids = new Set(responses.map((response) => response.id));
    assert.equal(ids.size, 100);
    assert.equal(rpc.messages.filter((message) => typeof message.id === "number").length, 100);

    const stats = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "stats" } });
    const peak = Number(JSON.parse(stats.result.content[0].text).results[0].description.split(":")[1]);
    assert.ok(peak <= 32, `peak concurrency was ${peak}`);
    assert.ok(peak > 1, `semaphore serialized everything (peak ${peak})`);

    rpc.send("ping", 9999);
    const sentinel = await rpc.nextMessage();
    assert.equal(sentinel.id, 9999);
  } finally {
    rpc.close();
  }
});

test("backpressure: unread stdout does not drop responses or hang", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    rpc.child.stdout.pause();
    const requests = Array.from({ length: 120 }, () =>
      rpc.request("tools/call", { name: "search_skills", arguments: { query: "big" } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    rpc.child.stdout.resume();
    const responses = await Promise.all(requests);
    assert.equal(responses.length, 120);
    for (const response of responses) {
      assert.ok((response.result.content[0].text as string).length > 10_000);
    }
    assert.equal(rpc.messages.filter((message) => typeof message.id === "number").length, 120);
    rpc.end();
    const exit = await rpc.waitExit(10_000);
    assert.equal(exit.code, 0, `stderr: ${rpc.stderr()}`);
  } finally {
    rpc.close();
  }
});

test("responses written before stdin ends are delivered; ending stdin exits cleanly", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    const requests = Array.from({ length: 100 }, () =>
      rpc.request("tools/call", { name: "search_skills", arguments: { query: "demo" } }),
    );
    const responses = await Promise.all(requests);
    assert.equal(responses.length, 100);
    assert.equal(rpc.messages.filter((message) => typeof message.id === "number").length, 100);
    // The SDK aborts still-in-flight requests when stdin ends, so the client
    // waits for its responses before closing the pipe.
    rpc.end();
    const exit = await rpc.waitExit(10_000);
    assert.equal(exit.code, 0, `stderr: ${rpc.stderr()}`);
  } finally {
    rpc.close();
  }
});

test("split, multi-line, and CRLF chunks are framed as one JSON per line", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    const first = JSON.stringify({ jsonrpc: "2.0", id: 7001, method: "ping" });
    const second = JSON.stringify({ jsonrpc: "2.0", id: 7002, method: "ping" });
    const third = JSON.stringify({ jsonrpc: "2.0", id: 7003, method: "ping" });
    rpc.chunk(first.slice(0, 10));
    rpc.chunk(`${first.slice(10)}\r\n${second}\n`);
    rpc.chunk(`${third}\n`);
    const one = await rpc.nextMessage();
    const two = await rpc.nextMessage();
    const three = await rpc.nextMessage();
    assert.deepEqual([one.id, two.id, three.id], [7001, 7002, 7003]);
    for (const message of [one, two, three]) assert.deepEqual(message.result, {});
    assert.equal(rpc.messages.length, 3);
  } finally {
    rpc.close();
  }
});

test("closing the read end of stdout (EPIPE) exits cleanly with code 0", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.child.stdout.destroy();
    rpc.send("ping", 5001);
    const exit = await rpc.waitExit(5000);
    assert.equal(exit.code, 0, `stderr: ${rpc.stderr()}`);
  } finally {
    rpc.close();
  }
});

test("invalid jsonrpc frames are dropped and notifications stay one-way", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();

    rpc.raw(JSON.stringify({ jsonrpc: "1.0", id: 90, method: "ping" }));
    rpc.raw(JSON.stringify({ id: 91, method: "ping" }));

    // Invalid-jsonrpc notifications have no id: no reply at all.
    rpc.raw(JSON.stringify({ jsonrpc: "1.0", method: "ping" }));
    rpc.raw(JSON.stringify({ jsonrpc: 2, method: "notifications/initialized" }));
    rpc.send("ping", 92);
    const sentinel = await rpc.nextMessage();
    assert.equal(sentinel.id, 92);
    assert.deepEqual(sentinel.result, {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(rpc.messages.length, 1);
  } finally {
    rpc.close();
  }
});

test("tools/call invalid arguments return the shared {code, message} tool results", async () => {
  const rpc = start();
  try {
    await initialized(rpc);

    const invalidParams: Array<[string, Record<string, unknown>]> = [
      ["search_skills", { query: "demo", extra: true }],
      ["search_skills", { query: "demo", limit: 0 }],
      ["search_skills", { query: "demo", limit: 16 }],
      ["search_skills", { query: "demo", limit: 1.5 }],
      ["search_skills", { query: "demo", root: 7 }],
      ["search_skills", { query: 42 }],
      ["search_skills", {}],
      ["locate_skill", { id: "demo", extra: true }],
      ["locate_skill", {}],
    ];
    for (const [name, args] of invalidParams) {
      const label = `${name} ${JSON.stringify(args)}`;
      const response = await rpc.request("tools/call", { name, arguments: args });
      assert.equal(response.error, undefined, label);
      assert.equal(response.result.isError, true, label);
      const payload = JSON.parse(response.result.content[0].text);
      assert.equal(payload.code, name === "search_skills" ? "INVALID_QUERY" : "INVALID_ID", label);
      assert.equal(typeof payload.message, "string", label);
      assert.ok(payload.message.length > 0, label);
    }

    const unknownField = await rpc.request("tools/call", {
      name: "search_skills",
      arguments: { query: "demo", extra: true },
    });
    assert.equal(JSON.parse(unknownField.result.content[0].text).message, "unknown field: extra");

    const allowed = await rpc.request("tools/call", {
      name: "search_skills",
      arguments: { query: "demo", limit: 15, root: "central" },
    });
    assert.equal(allowed.result.isError, undefined);
    assert.equal(JSON.parse(allowed.result.content[0].text).results[0].id, "demo");

    const blankQuery = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "   " } });
    assert.equal(blankQuery.result.isError, true);
    assert.equal(JSON.parse(blankQuery.result.content[0].text).code, "INVALID_QUERY");

    const longQuery = await rpc.request("tools/call", {
      name: "search_skills",
      arguments: { query: "x".repeat(4001) },
    });
    assert.equal(JSON.parse(longQuery.result.content[0].text).code, "INVALID_QUERY");

    const blankId = await rpc.request("tools/call", { name: "locate_skill", arguments: { id: "  " } });
    assert.equal(JSON.parse(blankId.result.content[0].text).code, "INVALID_ID");

    const longId = await rpc.request("tools/call", { name: "locate_skill", arguments: { id: "x".repeat(201) } });
    assert.equal(JSON.parse(longId.result.content[0].text).code, "INVALID_ID");
  } finally {
    rpc.close();
  }
});

test("a non-CatalogError thrown by a tool becomes an INTERNAL_ERROR tool result", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const response = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "explode" } });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    assert.equal(JSON.parse(response.result.content[0].text).code, "INTERNAL_ERROR");
  } finally {
    rpc.close();
  }
});

test("an unserializable tool result becomes an INTERNAL_ERROR tool result", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    const response = await rpc.request("tools/call", { name: "search_skills", arguments: { query: "circular" } });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.code, "INTERNAL_ERROR");
    assert.equal(payload.message, "tool result is not serializable");
    const ping = await rpc.request("ping");
    assert.deepEqual(ping.result, {});
  } finally {
    rpc.close();
  }
});

test("a single line over 1 MB closes the transport and exits without a protocol error", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    rpc.raw("x".repeat(1_048_600));
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The read buffer overflow closes the transport; it is not a JSON-RPC error.
    assert.equal(rpc.messages.length, 0, `unexpected messages: ${JSON.stringify(rpc.messages)}`);

    // The process must exit without the client closing stdin.
    const exit = await rpc.waitExit(10_000);
    assert.equal(exit.code, 0, `stderr: ${rpc.stderr()}`);
  } finally {
    rpc.close();
  }
});

test("id 0 is echoed for tool results and tool errors", async () => {
  const rpc = start();
  try {
    await initialized(rpc);
    rpc.clearMessages();
    rpc.raw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "tools/call",
        params: { name: "search_skills", arguments: { query: "demo" } },
      }),
    );
    const ok = await rpc.waitFor((message) => message.id === 0 && message.result !== undefined);
    assert.equal(JSON.parse(ok.result.content[0].text).results[0].id, "demo");

    rpc.raw(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "tools/call",
        params: { name: "search_skills", arguments: { query: "demo", extra: true } },
      }),
    );
    const bad = await rpc.waitFor((message) => message.id === 0 && message.result !== undefined);
    assert.equal(bad.error, undefined);
    assert.equal(bad.result.isError, true);
  } finally {
    rpc.close();
  }
});

test("stdout error while backpressured resolves pending writes and clears listeners", async () => {
  const input = new PassThrough();
  const output = new PassThrough({ writableHighWaterMark: 16, readableHighWaterMark: 16 });
  const run = runMcp({} as unknown as Catalog, { input, output });
  input.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: initParams(),
    })}\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(output.writableLength > 0, "expected the write to be buffered (backpressure)");

  output.emit("error", Object.assign(new Error("boom"), { code: "EIO" }));
  input.end();
  await Promise.race([
    run,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("runMcp hung after stdout error")), 2000)),
  ]);

  // The SDK transport keeps one tagged error listener attached to stdout to
  // swallow late write failures; runMcp removes its own listeners.
  assert.ok(output.listenerCount("error") <= 1, `error listeners: ${output.listenerCount("error")}`);
  assert.equal(output.listenerCount("close"), 0);
});

test("a custom input error resolves runMcp without hanging", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const run = runMcp({} as unknown as Catalog, { input, output });
  input.emit("error", new Error("boom"));
  await Promise.race([
    run,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("runMcp hung after input error")), 2000)),
  ]);
});
