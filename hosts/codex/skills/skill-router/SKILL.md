---
name: skill-router
description: Discover and route to 200+ local domain skills not already in context, including MATLAB/Simulink, CUDA/NCU profiling, Zotero literature, PDF/OCR (MinerU), Nature paper writing/review/figures, PPT/posters, Mermaid/draw.io diagrams, or any user-named skill. Skip for routine coding or general Q&A.
---

# Skill Router

For side files, read the links inside `SKILL.md`; `locate_skill` gives `topLevelDirs`. Do not recursively glob `**/*`. If unsure, call `search_skills("")` for a domain overview.

## Skill chaining

`skill-router` only returns paths; it does not execute skills, and hosts may not expose a `Skill` tool. After reading a `SKILL.md`, scan its Routing / When NOT to Use / Workflow / REQUIRED sections for other skill ids:

- `use X instead` is a route: switch to X only when the task matches.
- `before` / `after` / `requires` is a dependency: load X when that phase starts, not upfront.
- `manualOnly` skills are not auto-invoked. A subagent needs MCP access or the path passed by its parent.
