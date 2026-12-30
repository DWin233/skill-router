---
name: skill-router
description: Mandatory lookup before writing, debugging, optimizing, testing, or reviewing in covered local domains (150+ skills): C/C++ (C++20/23, MEX, templates, systems), CUDA/GPU kernels (generation, debugging, compute-sanitizer, NCU/Nsight profiling, benchmarking), MATLAB/Simulink (code, debugging, GPU/C++ codegen, parfor, live scripts, toolboxes), Zotero literature, PDF/OCR (MinerU), Nature/academic writing/review/figures, PPT/posters, Mermaid/draw.io diagrams, or any user-named skill. Only skip for casual chat, trivial syntax Q&A, or one-line edits.
---

# Skill Router

Before editing or answering in a covered domain, call `search_skills` (or `locate_skill` for a known id), then read the returned `SKILL.md` natively. If unsure whether a skill exists, call `search_skills("")` for a domain overview.

## Reuse in this conversation

If this conversation already contains a skill's id, description, or path (from an earlier `search_skills` or `locate_skill` result), or its loaded `SKILL.md` instructions, reuse it directly and do not call `search_skills` again for the same skill. Fall back to `search_skills` / `locate_skill` only when no relevant skill is known in the conversation or when unsure whether a skill exists.

For side files, read the links inside `SKILL.md`; `locate_skill` gives `topLevelDirs`. Do not recursively glob `**/*`.

## Skill chaining

`skill-router` only returns paths; it does not execute skills, and hosts may not expose a `Skill` tool. After reading a `SKILL.md`, scan its Routing / When NOT to Use / Workflow / REQUIRED sections for other skill ids:

- `use X instead` is a route: switch to X only when the task matches.
- `before` / `after` / `requires` is a dependency: load X when that phase starts, not upfront.
- `manualOnly` skills are not auto-invoked. A subagent needs MCP access or the path passed by its parent.
