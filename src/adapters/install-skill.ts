import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOSTS = ["codex", "agy", "opencode"] as const;
const TARGETS: Record<InstallHost, string> = {
  codex: path.join(".codex", "skills", "skill-router", "SKILL.md"),
  agy: path.join(".gemini", "config", "skills", "skill-router", "SKILL.md"),
  opencode: path.join(".config", "opencode", "skills", "skill-router", "SKILL.md"),
};

export type InstallHost = (typeof HOSTS)[number];
export type InstallTarget = InstallHost | "all";
export type InstallStatus = "created" | "updated" | "unchanged";

export interface InstallSkillOptions {
  host: InstallTarget;
  /** Overrides `os.homedir()`; tests pass a temp directory. */
  home?: string;
  /** Overwrite a target whose content differs from the source. */
  force?: boolean;
}

export interface InstallResult {
  host: InstallHost;
  path: string;
  status: InstallStatus;
}

/** The bootstrap skill shipped in the repository. */
export function defaultSkillSource(): string {
  return fileURLToPath(new URL("../../shared/skills/skill-router/SKILL.md", import.meta.url));
}

/**
 * Copy `shared/skills/skill-router/SKILL.md` into each selected host's skills
 * directory. All targets are preflighted first: a differing target without
 * `force` aborts before anything is written.
 */
export function installSkill(options: InstallSkillOptions): InstallResult[] {
  const requested = options.host as string;
  if (requested !== "all" && !(HOSTS as readonly string[]).includes(requested)) {
    throw new Error("host must be one of: codex, agy, opencode, all");
  }

  const source = defaultSkillSource();
  let content: string;
  try {
    content = fs.readFileSync(source, "utf8");
  } catch (error) {
    throw new Error(`cannot read bootstrap skill ${source}: ${message(error)}`, { cause: error });
  }

  const home = path.resolve(options.home ?? os.homedir());
  const hosts = requested === "all" ? [...HOSTS] : [requested as InstallHost];

  const plans = hosts.map((host) => {
    const target = path.join(home, TARGETS[host]);
    let existing: string | null = null;
    try {
      existing = fs.readFileSync(target, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new Error(`cannot read target ${target}: ${message(error)}`, { cause: error });
      }
    }

    if (existing === null) {
      return { host, target, status: "created" as InstallStatus, conflict: false };
    }
    if (existing === content) {
      return { host, target, status: "unchanged" as InstallStatus, conflict: false };
    }
    return {
      host,
      target,
      status: (options.force ? "updated" : "created") as InstallStatus,
      conflict: !options.force,
    };
  });

  const conflicts = plans.filter((plan) => plan.conflict).map((plan) => plan.target);
  if (conflicts.length > 0) {
    throw new Error(
      `target exists with different content: ${conflicts.join(", ")}; pass --force to overwrite`,
    );
  }

  for (const plan of plans) {
    if (plan.status === "unchanged") continue;
    fs.mkdirSync(path.dirname(plan.target), { recursive: true });
    fs.writeFileSync(plan.target, content, "utf8");
  }

  return plans.map(({ host, target, status }) => ({ host, path: target, status }));
}

/** `skill-router install-skill --host codex|agy|opencode|all [--force]`. */
export async function runInstallSkillCommand(
  argv: string[],
  options: { home?: string } = {},
): Promise<number> {
  const args = [...argv];
  const host = takeOption(args, "--host");
  if (host === undefined) {
    throw new Error("install-skill requires --host codex|agy|opencode|all");
  }
  const force = takeBoolean(args, "--force");

  const results = installSkill({
    host: host as InstallTarget,
    force,
    ...(options.home !== undefined ? { home: options.home } : {}),
  });
  for (const result of results) {
    process.stdout.write(`${result.status}\t${result.host}\t${result.path}\n`);
  }
  return 0;
}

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

function takeBoolean(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
