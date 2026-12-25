---
name: tlipoca9-review
description: Verify real behavior, check blast radius, trim redundant code and comments, and review or prepare a PR.
---

# `/tlipoca9-review`: Verify, trim, and ship-check

1. **Align first (multi-turn is fine)**: Inspect the diff and baseline commit, then restate what you will verify and trim in your own words, listing references to load and any proposed dead-code or comment cleanup in the Todo. Wait for approval.
2. **Execute to completion**: Once approved, run every verification, pass the matching tier in Review Gates alongside approved cleanup/fixes, re-verify, and return with concrete runtime evidence and a clean diff summary.

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`

## References (load only what applies)

- Prove real behavior: `~/.agents/vendor/pstack/references/principle-prove-it-works/INSTRUCTIONS.md`
- Blast radius on risky changes: `~/.agents/vendor/pstack/references/blast-radius/INSTRUCTIONS.md`
- Trim redundant code and comments: `~/.agents/vendor/pstack/references/principle-subtract-before-you-add/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-minimize-reader-load/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/no-comments/INSTRUCTIONS.md`
- Two-axis review & PR body: `~/.agents/vendor/mattpocock/references/code-review/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/pr/INSTRUCTIONS.md`
- Extended Diff Gate checklist for large branches or multi-round refactors (trajectory, cold-read, circuit breakers): read `references/deep-audit.md` in this skill's folder.
- Unexpected failure during verification: pull in `~/.agents/vendor/mattpocock/references/diagnosing-bugs/INSTRUCTIONS.md` and `~/.agents/vendor/pstack/references/principle-fix-root-causes/INSTRUCTIONS.md`.

## Rules

- Verify against the real artifact, never typechecks or mocks alone.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
