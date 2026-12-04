import { loadConfig, ConfigError } from "./core/config.ts";
import { Catalog } from "./core/catalog.ts";
import { runCliSafe } from "./adapters/cli.ts";
import { runMcp } from "./adapters/mcp.ts";

async function main(): Promise<void> {
  const args = [...process.argv.slice(2)];
  const configIndex = args.indexOf("--config");
  let configPath: string | undefined;
  if (configIndex >= 0) {
    configPath = args[configIndex + 1];
    if (!configPath) throw new ConfigError("--config requires a path");
    args.splice(configIndex, 2);
  }
  const config = loadConfig(configPath);
  const catalog = new Catalog(config);
  if (args.length === 0 || args[0] === "mcp") {
    await runMcp(catalog);
    return;
  }
  process.exitCode = await runCliSafe(args, catalog, config);
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    process.stderr.write(`${error.code}: ${error.message}\n`);
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 2;
});
