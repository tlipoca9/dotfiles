---
name: tlipoca9-review
description: Verify real behavior, check blast radius, trim redundant code and comments, and review or prepare a PR.
---

# `/tlipoca9-review`: Verify, trim, and ship-check

Choose the entry flow by whether you will modify code:

1. **Read-only PR/MR review (no repo edits)**: Read repository review rules (e.g. `.review/`, `AGENTS.md`, `CONTRIBUTING.md`) first, inspect the diff, commit trajectory, and prior review notes, then execute directly to a complete draft report—do not pause for alignment approval. Load `references/deep-audit.md` when a change spans multiple lenses or meets its sharding criteria. Never post external comments or mutate PR state unless explicitly asked.
2. **Self-review / ship-prep (code edits or cleanup allowed)**:
   - **Align first (multi-turn is fine)**: Inspect the diff and baseline commit, restate what you will verify and trim in your own words (including references to load and proposed cleanup), and wait for approval.
   - **Execute to completion**: Run every verification, pass the matching tier in Review Gates alongside approved cleanup/fixes, re-verify, and return concrete runtime evidence and a clean diff summary.

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`

## References (load only what applies)

- Prove real behavior: `~/.agents/vendor/pstack/references/principle-prove-it-works/INSTRUCTIONS.md`
- Blast radius on risky changes: `~/.agents/vendor/pstack/references/blast-radius/INSTRUCTIONS.md`
- Trim redundant code and comments: `~/.agents/vendor/pstack/references/principle-subtract-before-you-add/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-minimize-reader-load/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/no-comments/INSTRUCTIONS.md`
- Two-axis review & PR body: `~/.agents/vendor/mattpocock/references/code-review/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/pr/INSTRUCTIONS.md`
- Deep audit & multi-lens sharding (scale/hot-path subtraction, rollout/rollback, concurrency/SDK source, trajectory, circuit breakers): read `references/deep-audit.md` in this skill's folder.
- Unexpected failure during verification: pull in `~/.agents/vendor/mattpocock/references/diagnosing-bugs/INSTRUCTIONS.md` and `~/.agents/vendor/pstack/references/principle-fix-root-causes/INSTRUCTIONS.md`.

## Rules

- Verify against the real artifact and live dependency source, never typechecks, docs, or mocks alone.
- Adjudicate every candidate finding from first principles before reporting: verify triggering conditions against live code, drop false positives, and recommend subtraction or structural boundary fixes over bolt-on patches.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
