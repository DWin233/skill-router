import { fileURLToPath } from "node:url";
import { loadConfig, ConfigError } from "./core/config.ts";
import { Catalog } from "./core/catalog.ts";
import { isHookInvocation, runCliSafe } from "./adapters/cli.ts";
import { runMcp } from "./adapters/mcp.ts";

/** Bundled config copied next to `bin/`; used only to seed `${PLUGIN_DATA}`. */
const TEMPLATE_CONFIG_PATH = fileURLToPath(new URL("../config.jsonc", import.meta.url));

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
