# Skill Router

Path-only local skill router for coding agents. It indexes local `SKILL.md` files and returns absolute paths; it never returns file contents. The host reads the path with its own file tools.

- Two read-only MCP tools: `search_skills`, `locate_skill`
- CLI: `mcp`, `search`, `locate`, `hint`, `status`
- Zero runtime dependencies (Node 26 built-ins only)
- MCP stdio, legacy protocol `<= 2025-11-25` (protocol `2026-07-28` is rejected explicitly)

## Quick start

```powershell
cd F:\code\skill-router
npm install
npm test
npm run typecheck
npm run build          # dist/server.mjs (requires Bun)
```

`npm run build` uses Bun (`bun build --target=node`); install Bun or use a checked-in `dist/server.mjs` if you do not want to build.

Optional single-file build (Bun):

```powershell
bun run build:mcp      # dist/server.mjs
bun build src/index.ts --compile --minify --outfile dist/skill-router.exe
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
- `hint` early exit (before any scan): text shorter than 8 chars, a `/command`, or pure greeting/acknowledgement.
- `status --check-hosts`: reports `ok`/`denied`/`missing` for each configured root and symlink target. It does not modify host configuration.
- Exit codes: `0` success, `1` argument error, `2` configuration or scan error. Logs go to stderr; `--json` keeps stdout machine-readable.

### Host hooks (optional)

Use stdin JSON, never `"$PROMPT"` on the command line.

Codex `UserPromptSubmit`:

```powershell
node dist/server.mjs hint --stdin-hook codex --config C:\path\to\config.jsonc
```

Agy `PreInvocation`: the router reads `lastUserInput` and `invocationNum`, injects only when `invocationNum === 1`, and prints `{"injectSteps":[{"type":"text","text":"..."}]}`.

```powershell
node dist/server.mjs hint --stdin-hook agy --config C:\path\to\config.jsonc
```

No hook is required: the MCP `instructions` and tool descriptions are the baseline trigger. Hooks are an optional enhancement and should be measured for prompt-cache impact.

## Permissions

The host needs read access to both the logical root and every symlink target, for example:

- `C:\Users\<you>\.skills-manager\skills`
- `C:\Users\<you>\.matlab\agentic-toolkits\matlab\skills-catalog`

The router does not register these as native skill roots, does not modify host configuration, and does not read `references/`, `scripts/`, or asset contents.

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
shared/skills/  bootstrap skill source
tests/          node --test suites
```

## License

MIT. See `NOTICE` for the `opencode-lazy-se` inspiration and attribution.
