---
name: tlipoca9-draw
description: Create interactive architecture, workflow, sequence, ERD, or PR change diagrams and on-demand explainers.
---

# `/tlipoca9-draw`: Diagrams and visual explainers

Only generate diagrams, PR walkthroughs, or one-page explainers when explicitly requested; never proactively offer or suggest explainers.

## References (load only what applies)

- **Native diagrams, code analysis, or one-page explainers**: `~/.agents/vendor/archify/references/archify/INSTRUCTIONS.md` (CLI: `node ~/.agents/vendor/archify/references/archify/bin/archify.mjs`)
- **Git branch, diff, or PR/MR visual walkthroughs**: `~/.agents/vendor/archify/references/archify-pr/INSTRUCTIONS.md` (CLI: `node ~/.agents/vendor/archify/references/archify-pr/bin/archify-pr.mjs`)

## Rules

- When producing diagrams for a document still under review, confirm the prose outline and body first (using placeholders) before batch rendering.
- Treat explainer mode as strictly `on-demand`: never append offers to create a page, and never write `[archify explainer: ...]` flags into `AGENTS.md`.
- Write generated diagram workspaces and outputs outside the repo under `~/.local/state/agent-scratch/<repo-path>/draw/<slug>/` (`<repo-path>` relative to `$HOME`), unless the user specifies a repo path.
