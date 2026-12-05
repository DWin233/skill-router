# Skill Router

Path-only local skill router for coding agents. It indexes local `SKILL.md` files and returns absolute paths; it never returns file contents. The host reads the path with its own file tools.

- Two read-only MCP tools: `search_skills`, `locate_skill`
- CLI: `mcp`, `search`, `locate`, `hint`, `status`
- Zero runtime dependencies (Node 26 built-ins only)
- MCP stdio, legacy protocol `<= 2025-11-25` (protocol `2026-07-28` is rejected explicitly)

## Quick start

```powershell
cd C:\path\to\skill-router
npm install
npm test
npm run typecheck
npm run build          # dist/server.mjs (requires Bun)
npm run build:hosts    # dist/hosts/{codex,agy,opencode}
```

`npm run build` uses Bun (`bun build --target=node`); install Bun or use a checked-in `dist/server.mjs` if you do not want to build.

Optional single-file build (Bun):

```powershell
bun run build:mcp      # dist/server.mjs
bun run build:exe      # dist/skill-router.exe (~110 MB, only for machines without Node 26)
```

## Configuration

Default path order: `--config <path>` > `SKILL_ROUTER_CONFIG` > `~/.config/skill-router/config.jsonc`. A missing config is a `CONFIG_ERROR`; the router never guesses user directories.

```jsonc
{
  "roots": [
    {
      "path": "C:/Users/<you>/.skills-manager/skills",
      "label": "central",
      "followSymlinks": true,
      "allowedSymlinkTargets": [
        "C:/Users/<you>/.matlab/agentic-toolkits/matlab/skills-catalog"
      ]
    }
  ],
  "exclude": ["grill-with-docs", "handoff", "implement-spec"],
  "search": { "defaultLimit": 5, "maxLimit": 15, "maxSummaryChars": 240, "minScore": 1.5 },
  "index": {
    "bodyPrefixChars": 2048,
    "maxPrefixLines": 40,
    "maxHeadings": 6,
    "maxTriggerClauses": 12,
    "maxDescriptionChars": 2400,
    "locateDescriptionChars": 2400
  },
  "rules": {
    "zotero-suite": ["zotero", "文献", "论文", "标签"]
  },
  "aliases": [["文献", "论文", "paper", "zotero", "citation"]],
  "limits": {
    "maxDepth": 4,
    "maxSkills": 2000,
    "maxSkillBytes": 131072,
    "maxFrontmatterBytes": 8192,
    "refreshTtlMs": 30000
  },
  "hint": {
    "enabled": true,
    "limit": 2,
    "minScore": 4.0,
    "minCoverage": 0.5,
    "minQueryChars": 8,
    "minQueryTerms": 2,
    "maxSummaryChars": 80,
    "earlyExit": true
  }
}
```

`exclude` entries are skill ids. Excluded skills never appear in ordinary search results or domain buckets, but `locate_skill` still resolves them and an explicit `@id` query can still return one. `hint` never recommends `disable-model-invocation: true` skills.

## MCP

```powershell
node dist/server.mjs mcp --config C:\path\to\config.jsonc
# or, since no subcommand means mcp:
node dist/server.mjs --config C:\path\to\config.jsonc
```

`initialize` returns `instructions` telling the model to call `search_skills` and then read the returned path natively. Tools expose annotations `readOnlyHint`, `idempotentHint`, `destructiveHint: false`, `openWorldHint: false`.

`search_skills` returns:

```json
{
  "totalIndexed": 201,
  "returned": 1,
  "results": [
    {
      "id": "zotero-suite",
      "name": "zotero-suite",
      "summary": "...",
      "path": "C:/.../zotero-suite/SKILL.md",
      "domain": "general",
      "sizeBytes": 5321,
      "score": 12.34
    }
  ]
}
```

`locate_skill` returns `id`, `name`, `version`, full `description`, `path`, `baseDir`, `realPath`/`realBaseDir` when the skill is a symlink, `sizeBytes`, `topLevelDirs` (one-level `readdir`, never recursive), `domain`, `manualOnly`, and `root`.

Neither tool returns `body`, file contents, a recursive file list, or paths supplied by the caller.

## CLI

```text
skill-router mcp [--config <path>]
skill-router search "<query>" [-k N] [--root <label>] [--json]
skill-router locate <id> [--json]
skill-router hint "<text>" [--json]
skill-router hint --stdin-hook <codex|agy> [--json]
skill-router status [--json] [--check-hosts]
```

- `search`: summary is at most 240 chars; `limit` is clamped to 1..15.
- `hint`: dual gate `score >= 4.0 && coverage >= 0.50`, at most 2 hits, at most 80 chars summary. Text output is one line per hit: `[skill-router] <id> may apply — <summary> — <path>`. No hit prints nothing and exits 0.
- `hint --json`: `{"hits":[{"id","summary","path","score","coverage"}]}`.
- `hint --stdin-hook` is fail-open: config/scan errors exit 0 with no output, over-limit input does the same for Codex while Agy receives an empty `injectSteps`. A broken hook can never block a prompt. An invalid `--stdin-hook` value is still a normal exit 1.
- `hint` early exit (before any scan): text shorter than 8 chars, a `/command`, or pure greeting/acknowledgement.
- `status --check-hosts`: reports `ok`/`denied`/`missing` for each configured root and symlink target. It does not modify host configuration.
- Exit codes: `0` success, `1` argument error, `2` configuration or scan error. Logs go to stderr; `--json` keeps stdout machine-readable.

### Host hooks (optional)

Use stdin JSON, never `"$PROMPT"` on the command line.

Codex `UserPromptSubmit`:

```powershell
node dist/server.mjs hint --stdin-hook codex --config C:\path\to\config.jsonc
```

The Codex path prints `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}`; a bare line starting with `[` would be parsed as invalid JSON and fail the hook.

Agy `PreInvocation`: the router reads `lastUserInput` and `invocationNum`, injects only on the first invocation (`invocationNum === 0`, the counter is 0-based), and prints `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`.

```powershell
node dist/server.mjs hint --stdin-hook agy --config C:\path\to\config.jsonc
```

No hook is required: the MCP `instructions` and tool descriptions are the baseline trigger. Hooks are an optional enhancement and should be measured for prompt-cache impact.

## Permissions

The host needs read access to both the logical root and every symlink target, for example:

- `C:\Users\<you>\.skills-manager\skills`
- `C:\Users\<you>\.matlab\agentic-toolkits\matlab\skills-catalog`

The router does not register these as native skill roots, does not modify host configuration, and does not read `references/`, `scripts/`, or asset contents.

## Host packages (Phase 3)

`npm run build:hosts` writes three self-contained packages plus a local Codex marketplace. Each ships the same config, the same bootstrap skill, and a bundled Node server (OpenCode embeds the catalog in-process). None registers the central library as a native skills root, and the build touches no host configuration.

```text
dist/hosts/codex/     plugin.json + mcp.json + hooks/hooks.json + bin/server.mjs + skills/
dist/hosts/agy/       plugin.json + mcp_config.json + hooks.json + rules/ + bin/server.mjs + skills/
dist/hosts/opencode/  package.json + dist/plugin.js + skills/
dist/hosts/codex-marketplace/  .agents/plugins/marketplace.json + plugins/skill-router/
```

Every package includes its own `config.jsonc` with `~` paths; the server and hook commands pass it explicitly, so nothing depends on the caller's working directory.

### Codex

```powershell
codex plugin marketplace add C:\path\to\skill-router\dist\hosts\codex-marketplace
codex plugin add skill-router@skill-router-local
```

Installed plugins load from the Codex cache; re-run `codex plugin add` after a rebuild. Trust the `UserPromptSubmit` hook once via `/hooks` (or Settings → Hooks); untrusted hooks are listed but not executed. Use `/mcp` to verify plugin-provided servers (`codex mcp list` does not list them). Read-only sandbox mode already allows reading both catalogs, and plugin MCP servers run outside the sandbox.

### Agy

```powershell
agy plugin validate --strict dist\hosts\agy
agy plugin install dist\hosts\agy
```

`mcp_config.json` exposes the server as `skill-router_router` with both tools eager. Grant reads for both catalogs in `~/.gemini/config/config.json` (see Permissions). Do not use `--add-dir` and do not add the central library to `~/.gemini/config/skills.json`.

### OpenCode V2

Add the package directory to `plugins`:

```jsonc
{ "plugins": ["C:/path/to/skill-router/dist/hosts/opencode"] }
```

The plugin exports `{ id: "skill-router", setup }`, registers `search_skills`/`locate_skill` as direct tools (`codemode: false`), embeds one skill, and appends up to two hint lines (the configured limit) per prompt. Set `SKILL_ROUTER_HINT=0` to disable the prompt hook. Verify with `opencode api GET /api/plugin` and `/api/skill`: exactly one added skill and two added tools, with no per-skill growth from the central library.

### Magpie (Phase 4, not applied)

After the host packages are accepted, the library command would be:

```powershell
magpie library mcp add skill-router "node" "C:\path\to\skill-router\dist\server.mjs" "mcp" "--config" "C:\Users\<you>\.config\skill-router\config.jsonc" agents=codex,agy,opencode idle=300
```

This repo does not run it and does not modify `~/.config/magpie/library.json`.

## Tests and acceptance

```powershell
npm test
npm run typecheck
npm run build
node dist/server.mjs status --json
node dist/server.mjs status --check-hosts
node dist/server.mjs search "zotero 批量打标签" -k 5 --json
node dist/server.mjs locate zotero-suite --json
node dist/server.mjs hint "帮我给文献批量打标签"
node dist/server.mjs hint "今天天气怎么样"
```

Real-library acceptance uses invariants rather than fixed counts: `indexed === scanned - excluded`, diagnostics contain only `broken-symlink`, key skills exist, and both logical and real paths exist. See `PLAN.md` for the full contract.

## Layout

```text
src/core/       config, frontmatter, scanner, security, text/rank, catalog
src/adapters/   MCP stdio server, CLI
src/index.ts    entry point (no args/mcp -> MCP, otherwise CLI)
hosts/          Phase 3 host manifests and OpenCode plugin source
scripts/        build-hosts.ts
shared/skills/  bootstrap skill source
tests/          node --test suites
```

## License

MIT. See `NOTICE` for the `opencode-lazy-se` inspiration and attribution.
