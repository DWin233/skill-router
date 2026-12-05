import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Readable, Writable } from "node:stream";
import * as z from "zod";
import pkg from "../../package.json" with { type: "json" };
import { CatalogError } from "../core/catalog.ts";
import type { Catalog } from "../core/catalog.ts";
import type { SearchOptions } from "../core/types.ts";

const SERVER_VERSION: string = pkg.version;
const MAX_LINE = 1024 * 1024;
const MAX_INFLIGHT = 32;
const INSTRUCTIONS =
  "Use search_skills when a task may need a local specialized skill; read the returned SKILL.md path natively. Do not ask the router for file contents.";

const SEARCH_DESCRIPTION =
  "Search local skills for specialized workflows when the task may need a skill not already in context. Returns id, summary, absolute SKILL.md path, domain, and size; read the returned path natively. For a known skill id, use locate_skill instead.";
const LOCATE_DESCRIPTION =
  "Return a skill's full description, absolute SKILL.md path, baseDir, top-level directories, and metadata by id. Does not return file contents or a recursive file list.";
const TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SEARCH_SCHEMA = z
  .object({
    query: z.string(),
    limit: z.number().int().min(1).max(15).optional(),
    root: z.string().optional(),
  })
  .strict();
const LOCATE_SCHEMA = z.object({ id: z.string() }).strict();

export interface McpStreams {
  input?: Readable;
  output?: Writable;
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

function toolError(code: string, message: string): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ code, message }) }],
    isError: true,
  };
}

/**
 * Run one tool body and convert its outcome into an MCP tool result:
 * - `CatalogError` keeps its business code and message.
 * - Any other thrown value becomes INTERNAL_ERROR (never a protocol error).
 * - A value that cannot be JSON-serialized becomes an INTERNAL_ERROR result.
 */
async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  let value: unknown;
  try {
    value = await fn();
  } catch (err) {
    if (err instanceof CatalogError) return toolError(err.code, err.message);
    return toolError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
  }
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return toolError("INTERNAL_ERROR", "tool result is not serializable");
  }
  return { content: [{ type: "text", text }] };
}

export function buildServer(catalog: Catalog): McpServer {
  const limits = new Semaphore(MAX_INFLIGHT);
  const server = new McpServer(
    { name: "skill-router", version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false } } },
  );

  server.registerTool(
    "search_skills",
    {
      description: SEARCH_DESCRIPTION,
      inputSchema: SEARCH_SCHEMA,
      annotations: TOOL_ANNOTATIONS,
    },
    async (args) => {
      if (args.query.length > 0 && args.query.trim() === "") {
        return toolError("INVALID_QUERY", "query must not be blank");
      }
      if ([...args.query].length > 4000) {
        return toolError("INVALID_QUERY", "query exceeds 4000 characters");
      }
      const opts: SearchOptions = {};
      if (args.limit !== undefined) opts.limit = args.limit;
      if (args.root !== undefined) opts.root = args.root;
      return limits.run(() => runTool(() => catalog.search(args.query, opts)));
    },
  );

  server.registerTool(
    "locate_skill",
    {
      description: LOCATE_DESCRIPTION,
      inputSchema: LOCATE_SCHEMA,
      annotations: TOOL_ANNOTATIONS,
    },
    async (args) => {
      if (args.id.trim() === "") {
        return toolError("INVALID_ID", "id must not be empty");
      }
      if ([...args.id].length > 200) {
        return toolError("INVALID_ID", "id exceeds 200 characters");
      }
      return limits.run(() => runTool(() => catalog.locate(args.id)));
    },
  );

  return server;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Older/lenient clients send only `protocolVersion` in initialize. The MCP
 * schema requires `capabilities` and `clientInfo`, so default those two
 * optional handshake fields (never overwriting a supplied value).
 */
function normalizeInitialize(message: JSONRPCMessage): JSONRPCMessage {
  if (message === null || typeof message !== "object") return message;
  if (!("method" in message) || message.method !== "initialize") return message;
  const params: unknown = message.params;
  if (!isRecord(params)) return message;
  if (params.capabilities !== undefined && params.clientInfo !== undefined) return message;
  return {
    ...message,
    params: {
      ...params,
      capabilities: params.capabilities === undefined ? {} : params.capabilities,
      clientInfo:
        params.clientInfo === undefined ? { name: "unknown", version: "0.0.0" } : params.clientInfo,
    },
  } as JSONRPCMessage;
}

export async function runMcp(catalog: Catalog, streams: McpStreams = {}): Promise<void> {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  const transport = new StdioServerTransport(input, output, { maxBufferSize: MAX_LINE });
  const handle = serveStdio(() => buildServer(catalog), { transport });

  // Legacy clients (and this project's older tests) send only protocolVersion
  // in initialize. The SDK's request schema requires capabilities/clientInfo,
  // so fill the optional handshake fields before the SDK validates them.
  const innerOnMessage = transport.onmessage;
  transport.onmessage = (message: JSONRPCMessage) => {
    innerOnMessage?.(normalizeInitialize(message));
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      input.off("end", finish);
      input.off("close", finish);
      input.off("error", finish);
      output.off("close", finish);
      output.off("error", finish);
      resolve();
    };
    input.on("end", finish);
    input.on("close", finish);
    input.on("error", finish);
    output.on("close", finish);
    output.on("error", finish);
    // The transport can also close on its own (read-buffer overflow, stdout
    // failure). Chain the entry's own close hook so the connection ends here
    // too instead of waiting for a stream event that may never arrive.
    const innerClose = transport.onclose;
    transport.onclose = () => {
      innerClose?.();
      finish();
    };
    // Already-closed custom streams cannot emit the events above.
    if (input.destroyed || input.readableEnded || output.destroyed || output.writableEnded) {
      finish();
    }
  });

  await handle.close();
  // A read-buffer overflow closes the transport but leaves the default stdin
  // pipe referenced; without this the process hangs after the connection is
  // already dead.
  if (input === process.stdin) {
    const stdin = input as typeof process.stdin & { unref?: () => void };
    stdin.unref?.();
  }
}
