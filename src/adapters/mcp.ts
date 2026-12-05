import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import pkg from "../../package.json" with { type: "json" };
import { Catalog, CatalogError } from "../core/catalog.ts";
import type { SearchOptions } from "../core/types.ts";

const SERVER_VERSION: string = pkg.version;
const MAX_LINE = 1024 * 1024;
const MAX_INFLIGHT = 32;
const FALLBACK_VERSION = "2025-11-25";
const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
// server/discover advertises only versions served with modern per-request
// semantics; legacy revisions are negotiated through initialize.
const MODERN_VERSIONS = [MODERN_VERSION];
const SERVER_INFO = { name: "skill-router", version: SERVER_VERSION };
const CAPABILITIES = { tools: { listChanged: false } };
const META_PROTOCOL = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const DISCOVER_TTL_MS = 300_000;
const INSTRUCTIONS =
  "Use search_skills when a task may need a local specialized skill; read the returned SKILL.md path natively. Do not ask the router for file contents.";

export const TOOLS = [
  {
    name: "search_skills",
    description:
      "Search local skills for specialized workflows when the task may need a skill not already in context. Returns id, summary, absolute SKILL.md path, domain, and size; read the returned path natively. For a known skill id, use locate_skill instead.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 15 },
        root: { type: "string" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "locate_skill",
    description:
      "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface McpStreams {
  input?: Readable;
  output?: Writable;
}

export function isEpipe(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "EPIPE" || code === "ECONNRESET";
}

class ProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
    this.name = "ProtocolError";
  }
}

function result(id: unknown, value: unknown) {
  return { jsonrpc: "2.0", id, result: value };
}

function error(id: unknown, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type RequestEra =
  | { era: "legacy" }
  | { era: "modern" }
  | { era: "bad"; code: number; message: string; data?: unknown };

/**
 * 2026-07-28 has no handshake: every request declares its version and client
 * capabilities in params._meta. A _meta without an MCP protocol version (for
 * example only progressToken) still belongs to the legacy era.
 */
function classifyRequest(params: unknown): RequestEra {
  if (params === undefined) return { era: "legacy" };
  if (!isPlainObject(params)) return { era: "bad", code: -32602, message: "invalid params" };
  const meta = params._meta;
  if (meta === undefined) return { era: "legacy" };
  if (!isPlainObject(meta)) {
    return { era: "bad", code: -32602, message: "invalid params: params._meta must be an object" };
  }
  const version = meta[META_PROTOCOL];
  const hasModernField =
    version !== undefined || meta[META_CLIENT_CAPS] !== undefined || meta[META_CLIENT_INFO] !== undefined;
  if (!hasModernField) return { era: "legacy" };
  if (typeof version !== "string") {
    return {
      era: "bad",
      code: -32602,
      message: "invalid params: params._meta[io.modelcontextprotocol/protocolVersion] must be a string",
    };
  }
  if (version !== MODERN_VERSION) {
    return {
      era: "bad",
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: MODERN_VERSIONS, requested: version },
    };
  }
  if (!isPlainObject(meta[META_CLIENT_CAPS])) {
    return {
      era: "bad",
      code: -32602,
      message:
        "invalid params: params._meta[io.modelcontextprotocol/clientCapabilities] must be an object",
    };
  }
  return { era: "modern" };
}

/** Modern results are polymorphic and carry server identity on every response. */
function modernResult(value: Record<string, unknown>): Record<string, unknown> {
  return {
    resultType: "complete",
    ...value,
    _meta: { [META_SERVER_INFO]: SERVER_INFO },
  };
}

const SEARCH_KEYS = new Set(["query", "limit", "root"]);
const LOCATE_KEYS = new Set(["id"]);

async function callTool(catalog: Catalog, name: string, args: Record<string, unknown>) {
  if (name === "search_skills") {
    for (const key of Object.keys(args)) {
      if (!SEARCH_KEYS.has(key)) throw new ProtocolError(-32602, `unexpected argument: ${key}`);
    }
    if (args.limit !== undefined) {
      if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 15) {
        throw new ProtocolError(-32602, "limit must be an integer between 1 and 15");
      }
    }
    if (args.root !== undefined && typeof args.root !== "string") {
      throw new ProtocolError(-32602, "root must be a string");
    }
    if (typeof args.query !== "string") throw new CatalogError("INVALID_QUERY", "query must be a string");
    if (args.query.length > 0 && args.query.trim() === "") {
      throw new CatalogError("INVALID_QUERY", "query must not be blank");
    }
    if ([...args.query].length > 4000) throw new CatalogError("INVALID_QUERY", "query exceeds 4000 characters");
    const opts: SearchOptions = {};
    if (typeof args.limit === "number") opts.limit = args.limit;
    if (typeof args.root === "string") opts.root = args.root;
    return catalog.search(args.query, opts);
  }
  if (name === "locate_skill") {
    for (const key of Object.keys(args)) {
      if (!LOCATE_KEYS.has(key)) throw new ProtocolError(-32602, `unexpected argument: ${key}`);
    }
    if (typeof args.id !== "string") throw new CatalogError("INVALID_ID", "id must be a string");
    if (args.id.trim() === "") throw new CatalogError("INVALID_ID", "id must not be empty");
    if ([...args.id].length > 200) throw new CatalogError("INVALID_ID", "id exceeds 200 characters");
    return catalog.locate(args.id);
  }
  throw new CatalogError("METHOD_NOT_FOUND", `Unknown tool: ${name}`);
}

/** Serialize tool calls: at most `size` may be in flight, the rest wait their turn. */
class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(size: number) {
    this.available = size;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const slot = await this.acquire();
    try {
      return await task();
    } finally {
      slot();
    }
  }

  private acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available--;
      return Promise.resolve(() => this.release());
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push(() => resolve(() => this.release()));
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available++;
  }
}

export async function runMcp(catalog: Catalog, streams: McpStreams = {}): Promise<void> {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  const limits = new Semaphore(MAX_INFLIGHT);
  const tasks = new Set<Promise<void>>();
  const drainWaiters = new Set<() => void>();
  let rl: Interface | null = null;
  let initialized = false;
  let closed = false;
  let stdoutFailed = false;

  let writeChain: Promise<void> = Promise.resolve();

  const resumeInput = (): void => {
    if (closed) return;
    rl?.resume();
    input.resume();
  };

  const resolveDrains = (): void => {
    for (const finish of [...drainWaiters]) finish();
    drainWaiters.clear();
  };

  const onStdoutError = (err: NodeJS.ErrnoException): void => {
    if (isEpipe(err) && output === process.stdout) process.exit(0);
    stdoutFailed = true;
    resolveDrains();
    resumeInput();
  };
  const onStdoutClose = (): void => {
    stdoutFailed = true;
    resolveDrains();
    resumeInput();
  };
  output.on("error", onStdoutError);
  output.on("close", onStdoutClose);

  const writeChunk = (line: string): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stdoutFailed) {
        resolve();
        return;
      }
      let ok: boolean;
      try {
        ok = output.write(line);
      } catch (err) {
        if (isEpipe(err) && output === process.stdout) process.exit(0);
        stdoutFailed = true;
        resolve();
        return;
      }
      if (ok || stdoutFailed) {
        resolve();
        return;
      }
      // Backpressure: stop consuming input until the output buffer drains.
      rl?.pause();
      input.pause();
      const finish = (): void => {
        drainWaiters.delete(finish);
        output.removeListener("drain", finish);
        resumeInput();
        resolve();
      };
      drainWaiters.add(finish);
      output.once("drain", finish);
    });

  const send = (message: unknown): Promise<void> => {
    const line = `${JSON.stringify(message)}\n`;
    const next = writeChain.then(() => writeChunk(line));
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const track = (promise: Promise<void>): void => {
    const guarded = promise.catch(() => undefined);
    tasks.add(guarded);
    void guarded.then(() => {
      tasks.delete(guarded);
    });
  };

  const sendResult = (id: unknown, value: unknown): void => {
    if (id === undefined) return; // JSON-RPC notification: never answer.
    track(send(result(id, value)));
  };

  const sendError = (id: unknown, code: number, message: string, data?: unknown): void => {
    if (id === undefined && code !== -32700 && code !== -32600) return; // notification: no reply
    track(send(error(id, code, message, data)));
  };

  const handleInitialize = (id: unknown, params: unknown): void => {
    if (params !== undefined && !isPlainObject(params)) {
      sendError(id, -32602, "invalid params");
      return;
    }
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
    if (requested === MODERN_VERSION) {
      sendError(
        id,
        -32602,
        `unsupported protocol version: ${MODERN_VERSION} via initialize; modern clients must use server/discover and per-request _meta; legacy initialize supports versions <= ${FALLBACK_VERSION}`,
      );
      return;
    }
    const version = requested !== undefined && LEGACY_VERSIONS.includes(requested) ? requested : FALLBACK_VERSION;
    initialized = true;
    sendResult(id, {
      protocolVersion: version,
      capabilities: CAPABILITIES,
      serverInfo: SERVER_INFO,
      instructions: INSTRUCTIONS,
    });
  };

  const handleDiscover = (id: unknown): void => {
    sendResult(id, {
      resultType: "complete",
      supportedVersions: MODERN_VERSIONS,
      capabilities: CAPABILITIES,
      instructions: INSTRUCTIONS,
      ttlMs: DISCOVER_TTL_MS,
      cacheScope: "private",
      _meta: { [META_SERVER_INFO]: SERVER_INFO },
    });
  };

  const runTool = async (
    id: unknown,
    name: string,
    args: Record<string, unknown>,
    modern: boolean,
  ): Promise<void> => {
    try {
      const value = await limits.run(() => callTool(catalog, name, args));
      let text: string;
      try {
        text = JSON.stringify(value);
      } catch {
        await send(error(id, -32603, "internal error: tool result is not serializable"));
        return;
      }
      const payload = { content: [{ type: "text", text }] };
      await send(result(id, modern ? modernResult(payload) : payload));
    } catch (err) {
      if (err instanceof ProtocolError) {
        await send(error(id, err.code, err.message));
        return;
      }
      if (err instanceof CatalogError && err.code === "METHOD_NOT_FOUND") {
        // Both legacy and modern tool specs require -32602 for unknown tools.
        await send(error(id, -32602, err.message));
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const errorCode = err instanceof CatalogError ? err.code : "INTERNAL_ERROR";
      const payload = {
        content: [{ type: "text", text: JSON.stringify({ code: errorCode, message }) }],
        isError: true,
      };
      await send(result(id, modern ? modernResult(payload) : payload));
    }
  };

  const handleLine = (line: string): void => {
    if (closed) return;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE) {
      sendError(null, -32700, "line exceeds 1 MB");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, "parse error");
      return;
    }
    if (Array.isArray(parsed)) {
      sendError(null, -32600, "batch requests are not supported");
      return;
    }
    if (!isPlainObject(parsed)) {
      sendError(null, -32600, "invalid request");
      return;
    }
    const request = parsed as JsonRpcRequest;
    const id = request.id;
    if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
      sendError(null, -32600, "invalid request: id must be a string or number");
      return;
    }
    if (request.jsonrpc !== "2.0") {
      // Invalid-version notifications are one-way; requests get an error.
      if (id !== undefined) sendError(id, -32600, "invalid request: jsonrpc must be \"2.0\"");
      return;
    }
    const method = request.method;
    if (typeof method !== "string") {
      if (id !== undefined) sendError(id, -32600, "invalid request");
      return;
    }
    // Every notification, known or unknown, is one-way.
    if (method.startsWith("notifications/")) return;
    if (method === "server/discover") {
      const era = classifyRequest(request.params);
      if (era.era === "bad") {
        sendError(id, era.code, era.message, era.data);
        return;
      }
      if (era.era !== "modern") {
        sendError(
          id,
          -32602,
          "invalid params: server/discover requires _meta with protocolVersion and clientCapabilities",
        );
        return;
      }
      handleDiscover(id);
      return;
    }
    if (method === "initialize") {
      const era = classifyRequest(request.params);
      if (era.era === "bad") {
        sendError(id, era.code, era.message, era.data);
        return;
      }
      if (era.era === "modern") {
        sendError(id, -32601, "method not found: initialize was removed in 2026-07-28");
        return;
      }
      handleInitialize(id, request.params);
      return;
    }
    const era = classifyRequest(request.params);
    if (era.era === "bad") {
      sendError(id, era.code, era.message, era.data);
      return;
    }
    const modern = era.era === "modern";
    if (!modern && !initialized) {
      sendError(id, -32002, "server not initialized");
      return;
    }
    if (method === "ping") {
      // ping was removed from the modern revision.
      if (modern) {
        sendError(id, -32601, "method not found: ping was removed in 2026-07-28");
        return;
      }
      sendResult(id, {});
      return;
    }
    if (method === "tools/list") {
      const payload = modern
        ? { tools: TOOLS, ttlMs: DISCOVER_TTL_MS, cacheScope: "private" }
        : { tools: TOOLS };
      sendResult(id, modern ? modernResult(payload) : payload);
      return;
    }
    if (method === "tools/call") {
      const params = request.params;
      if (params !== undefined && !isPlainObject(params)) {
        sendError(id, -32602, "invalid params");
        return;
      }
      const name = isPlainObject(params) ? params.name : undefined;
      if (typeof name !== "string" || name.length === 0) {
        sendError(id, -32602, "tool name is required");
        return;
      }
      const rawArgs = isPlainObject(params) ? params.arguments : undefined;
      if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
        sendError(id, -32602, "arguments must be an object");
        return;
      }
      if (id === undefined) return;
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      track(runTool(id, name, args, modern));
      return;
    }
    if (method === "prompts/list" || method === "resources/list" || method === "resources/templates/list") {
      sendError(id, -32601, "method not found");
      return;
    }
    sendError(id, -32601, "method not found");
  };

  rl = createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    try {
      handleLine(line);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendError(null, -32603, `internal error: ${message}`);
    }
  });

  await new Promise<void>((resolve) => {
    rl!.once("close", () => {
      closed = true;
      resolve();
    });
  });

  // Flush every accepted request (including those still waiting on the semaphore).
  while (tasks.size > 0) {
    await Promise.allSettled([...tasks]);
  }
  await writeChain;
  output.removeListener("error", onStdoutError);
  output.removeListener("close", onStdoutClose);
}
