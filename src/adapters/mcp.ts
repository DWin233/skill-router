import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult, JSONRPCMessage } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Readable, Writable } from "node:stream";
import * as z from "zod";
import pkg from "../../package.json" with { type: "json" };
import { CatalogError } from "../core/catalog.ts";
import type { Catalog } from "../core/catalog.ts";
import {
  executeLocate,
  executeSearch,
  LOCATE_INPUT_SCHEMA,
  LOCATE_TOOL,
  SEARCH_INPUT_SCHEMA,
  SEARCH_TOOL,
} from "../toolset.ts";

const SERVER_VERSION: string = pkg.version;
const MAX_LINE = 1024 * 1024;
const MAX_INFLIGHT = 32;
// The shared schema type is structurally a JSON Schema but lacks zod's index
// signature, so bridge it once at the conversion boundary.
type JsonSchemaInput = Parameters<typeof z.fromJSONSchema>[0];
const INSTRUCTIONS =
  "Use search_skills when a task may need a local specialized skill; read the returned SKILL.md path natively. Do not ask the router for file contents.";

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
    SEARCH_TOOL.name,
    {
      description: SEARCH_TOOL.description,
      inputSchema: z.fromJSONSchema(SEARCH_INPUT_SCHEMA as unknown as JsonSchemaInput),
      annotations: SEARCH_TOOL.annotations,
    },
    async (args) => {
      return limits.run(() => runTool(() => executeSearch(catalog, args)));
    },
  );

  server.registerTool(
    LOCATE_TOOL.name,
    {
      description: LOCATE_TOOL.description,
      inputSchema: z.fromJSONSchema(LOCATE_INPUT_SCHEMA as unknown as JsonSchemaInput),
      annotations: LOCATE_TOOL.annotations,
    },
    async (args) => {
      return limits.run(() => runTool(() => executeLocate(catalog, args)));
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
