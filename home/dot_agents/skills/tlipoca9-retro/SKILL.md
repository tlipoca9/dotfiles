---
name: tlipoca9-retro
description: Turn recurring mistakes into structural checks, prune bloated agent docs, or review upstream vendor updates.
---

# `/tlipoca9-retro`: Harden and review assets

1. **Align first (multi-turn is fine)**: Restate the friction or asset-review scope in your own words with the references to load and a concise Todo. Wait for approval.
2. **Confirm before mutating**: Pause for confirmation on proposed structural checks, rule removals, or vendor routing swaps before applying them, then finish and verify end-to-end.

## References (load only what applies)

- Session retro & structural hardening: `~/.agents/vendor/mattpocock/references/retro/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/correct/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-encode-lessons-in-structure/INSTRUCTIONS.md`
- Prune bloated agent docs: `~/.agents/vendor/pstack/references/no-prose/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/writing-for-agents/INSTRUCTIONS.md`
- Upstream vendor check: run `uv run ~/.agents/vendor/sync.py --check`, summarize meaningful upstream changes in 3–5 bullets, and propose concrete routing swaps for the user to decide.
- Multi-session skill & router audit (digest mining): read `references/session-audit.md` in this skill's folder.

## Rules

- Prefer structural enforcement (architecture, types, lint, CI, tests) over adding more prose.
- Never swap workflow routing automatically on vendor updates; present evidence and let the user decide.
- Write scratch notes or audit dumps under `~/.local/state/agent-scratch/<repo-path>/<task-slug>/` (`<repo-path>` relative to `$HOME`), keeping the repo clean.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
