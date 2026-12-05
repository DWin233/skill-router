import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import pkg from "../../package.json" with { type: "json" };
import type { Catalog } from "../core/catalog.ts";
import { buildServer } from "./mcp.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 47321;
/** Shared with the MCP handler so the transport and the bridge agree on the bound. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface HttpServerOptions {
  /** Loopback host to bind. Defaults to `127.0.0.1`. */
  host?: string;
  /** TCP port. Defaults to `47321`; `0` lets the OS choose (tests only). */
  port?: number;
}

export interface HttpListenInfo {
  host: string;
  port: number;
}

export interface HttpServerHandle {
  /** The raw Node HTTP server. */
  server: Server;
  /** The Streamable HTTP MCP handler backing `/mcp`. */
  handler: McpHttpHandler;
  /** Start listening and resolve with the actual bound address. */
  listen: () => Promise<HttpListenInfo>;
}

function assertLoopbackHost(host: string): string {
  const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const lower = normalized.toLowerCase();
  if (!LOOPBACK_HOSTS.has(lower)) {
    throw new Error(`host must be a loopback address (127.0.0.1, ::1, localhost): ${host}`);
  }
  return lower;
}

function assertProgrammaticPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer between 0 and 65535");
  }
}

function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

function requestUrl(req: IncomingMessage, fallbackOrigin: string): URL {
  const target = req.url ?? "/";
  const hostHeader = req.headers.host;
  if (hostHeader) {
    try {
      return new URL(target, `http://${hostHeader}`);
    } catch {
      // The host header is copied verbatim into the Request headers, so the
      // Host check still rejects it; this fallback only keeps URL parsing alive.
    }
  }
  return new URL(target, fallbackOrigin);
}

function headersFromNode(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

/** Local Node `http` -> Web `Request` bridge (no extra dependencies). */
function toWebRequest(req: IncomingMessage, fallbackOrigin: string): Request {
  const method = req.method ?? "GET";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: headersFromNode(req),
  };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  return new Request(requestUrl(req, fallbackOrigin), init);
}

function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  contentType = "text/plain; charset=utf-8",
): void {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("content-type", contentType);
  res.setHeader("content-length", Buffer.byteLength(text));
  res.end(text);
}

/** Local Web `Response` -> Node `http` bridge. Never throws on client disconnect. */
async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel();
    return;
  }

  res.statusCode = response.status;
  if (response.statusText) res.statusMessage = response.statusText;

  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() === "set-cookie") continue;
    res.setHeader(name, value);
  }

  if (response.body === null) {
    res.end();
    return;
  }

  res.flushHeaders();
  try {
    await pipeline(Readable.fromWeb(response.body), res);
  } catch {
    // Aborted client or already-sent headers: destroy quietly instead of
    // turning a disconnected request into an unhandled rejection.
    if (!res.destroyed) res.destroy();
  }
}

function requestFailed(res: ServerResponse, error: unknown): void {
  process.stderr.write(
    `[skill-router] http request failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendText(res, 500, "internal error");
}

interface RequestDeps {
  catalog: Catalog;
  mcp: McpHttpHandler;
  fallbackOrigin: string;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RequestDeps,
): Promise<void> {
  let request: Request;
  try {
    request = toWebRequest(req, deps.fallbackOrigin);
  } catch {
    sendText(res, 400, "bad request");
    return;
  }

  const rejected =
    hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
    originValidationResponse(request, localhostAllowedOrigins());
  if (rejected) {
    await sendWebResponse(res, rejected);
    return;
  }

  const url = new URL(request.url);
  if (url.pathname === "/health") {
    if (request.method !== "GET") {
      sendText(res, 404, "not found");
      return;
    }
    const report = await deps.catalog.status();
    const payload = {
      ok: true,
      service: "skill-router",
      version: pkg.version,
      pid: process.pid,
      indexed: report.indexed,
      entries: report.entries,
    };
    sendText(res, 200, JSON.stringify(payload), "application/json");
    return;
  }

  if (url.pathname === "/mcp") {
    if (request.method !== "POST" && request.method !== "GET" && request.method !== "DELETE") {
      sendText(res, 404, "not found");
      return;
    }
    const response = await deps.mcp.fetch(request);
    await sendWebResponse(res, response);
    return;
  }

  sendText(res, 404, "not found");
}

/**
 * Build the local Streamable HTTP MCP endpoint. Reuses the same `buildServer`
 * factory as stdio so both protocol eras share one tool contract.
 */
export function createHttpServer(catalog: Catalog, options: HttpServerOptions = {}): HttpServerHandle {
  const host = assertLoopbackHost(options.host ?? DEFAULT_HOST);
  const port = options.port ?? DEFAULT_PORT;
  assertProgrammaticPort(port);

  const mcp = createMcpHandler(() => buildServer(catalog), {
    legacy: "stateless",
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    onerror: (error) => {
      process.stderr.write(`[skill-router] mcp error: ${error.message}\n`);
    },
  });

  const deps: RequestDeps = {
    catalog,
    mcp,
    fallbackOrigin: `http://${formatHostForUrl(host)}:${port}`,
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res, deps).catch((error: unknown) => requestFailed(res, error));
  });

  let started = false;
  const listen = (): Promise<HttpListenInfo> => {
    if (started) return Promise.reject(new Error("server is already listening"));
    started = true;
    return new Promise<HttpListenInfo>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        const address = server.address() as AddressInfo | string | null;
        if (address === null || typeof address === "string") {
          reject(new Error("server did not bind to a TCP port"));
          return;
        }
        resolve({ host: address.address, port: address.port });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  };

  return { server, handler: mcp, listen };
}

/**
 * Start the HTTP endpoint, log the URL to stderr, and keep serving until
 * SIGINT/SIGTERM. Shutdown closes the MCP handler and the HTTP server.
 */
export async function runHttp(catalog: Catalog, options: HttpServerOptions = {}): Promise<void> {
  const { server, handler, listen } = createHttpServer(catalog, options);
  const { host, port } = await listen();
  process.stderr.write(`skill-router listening on http://${formatHostForUrl(host)}:${port}/mcp\n`);

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });

  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server.closeIdleConnections();
  await handler.close();
  await closed;
}
