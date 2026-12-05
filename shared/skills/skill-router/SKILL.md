---
name: skill-router
description: Discover and route to 200+ local domain skills not already in context, including MATLAB/Simulink, CUDA/NCU profiling, Zotero literature, PDF/OCR (MinerU), Nature paper writing/review/figures, PPT/posters, Mermaid/draw.io diagrams, or any user-named skill. Skip for routine coding or general Q&A.
---

# Skill Router

1. Call `search_skills` with the task's keywords (Chinese or English). For a known id, call `locate_skill` instead.
2. Read the returned `path` with your native read tool.
3. For side files, read the links inside `SKILL.md`; `locate_skill` gives `topLevelDirs`. Do not recursively glob `**/*`.
4. Do not ask the router for file contents; it only returns locations.
5. If unsure, call `search_skills("")` for a domain overview.

## Skill chaining

`skill-router` only returns paths; it does not execute skills. If a `SKILL.md` says to invoke another skill by name, resolve it with `locate_skill(id)` or `search_skills(query)` and read the returned `SKILL.md` with your native read tool. Do not expect a host `Skill` tool. A `manualOnly` skill cannot be auto-invoked, and a subagent needs MCP access or the path passed by its parent.
