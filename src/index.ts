import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigError } from "./core/config.ts";
import { Catalog } from "./core/catalog.ts";
import { isHookInvocation, runCliSafe } from "./adapters/cli.ts";
import { runDaemonCommand } from "./adapters/daemon.ts";
import { runInstallSkillCommand } from "./adapters/install-skill.ts";
import { runMcp } from "./adapters/mcp.ts";

/**
 * Host bundles carry `config.jsonc` next to `bin/`; the source checkout uses
 * `hosts/config.template.jsonc`. Only the first existing path is a seed template.
 */
const BUNDLED_TEMPLATE = fileURLToPath(new URL("../config.jsonc", import.meta.url));
const SOURCE_TEMPLATE = fileURLToPath(new URL("../hosts/config.template.jsonc", import.meta.url));
const TEMPLATE_CONFIG_PATH = existsSync(BUNDLED_TEMPLATE) ? BUNDLED_TEMPLATE : SOURCE_TEMPLATE;

/** Removes a value-taking flag from argv and returns its value. */
function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`${name} requires a value`);
  }
  args.splice(index, 2);
  return value;
}

/** `serve` keeps `--host`/`--port` parsing here so the stdio path never loads http.ts. */
function parseServeOptions(argv: string[]): { host: string; port: number } {
  const args = [...argv];
  const host = takeOption(args, "--host") ?? "127.0.0.1";
  const portRaw = takeOption(args, "--port");
  let port = 47321;
  if (portRaw !== undefined) {
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
      throw new Error("port must be an integer between 1 and 65535");
    }
    port = Number(portRaw);
  }
  return { host, port };
}

/** Command failures outside the catalog path print one line and exit 1. */
async function runEarly(fn: () => Promise<number>): Promise<number> {
  try {
    return await fn();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function main(): Promise<void> {
  const args = [...process.argv.slice(2)];
  const hookMode = isHookInvocation(args);
  const configIndex = args.indexOf("--config");
  let configPath: string | undefined;
  if (configIndex >= 0) {
    configPath = args[configIndex + 1];
    if (!configPath) throw new ConfigError("--config requires a path");
    args.splice(configIndex, 2);
  }

  // These commands do not need a valid skill-router config.
  if (args[0] === "daemon") {
    process.exitCode = await runEarly(() => runDaemonCommand(args.slice(1), { configPath }));
    return;
  }
  if (args[0] === "install-skill") {
    process.exitCode = await runEarly(() => runInstallSkillCommand(args.slice(1)));
    return;
  }

  if (args[0] === "serve") {
    const { host, port } = parseServeOptions(args.slice(1));
    const config = loadConfig(configPath, process.env, TEMPLATE_CONFIG_PATH);
    const catalog = new Catalog(config);
    const { runHttp } = await import("./adapters/http.ts");
    await runHttp(catalog, { host, port });
    return;
  }

  const config = loadConfig(configPath, process.env, TEMPLATE_CONFIG_PATH);
  const catalog = new Catalog(config);
  if (args.length === 0 || args[0] === "mcp") {
    await runMcp(catalog);
    return;
  }
  process.exitCode = await runCliSafe(args, catalog, config, { failOpen: hookMode });
}

main().catch((error: unknown) => {
  // A broken config or scan must not block a host prompt (Codex blocks on exit 2).
  if (isHookInvocation(process.argv.slice(2))) {
    process.exitCode = 0;
    return;
  }
  if (error instanceof ConfigError) {
    process.stderr.write(`${error.code}: ${error.message}\n`);
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 2;
});
