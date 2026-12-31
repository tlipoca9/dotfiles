---
name: tlipoca9-review
description: Verify real behavior, check blast radius, trim redundant code and comments, and review or prepare a PR.
---

# `/tlipoca9-review`: Verify, trim, and ship-check

Choose the entry flow by whether you will modify code:

1. **Read-only PR/MR review (no repo edits)**: Read repository review rules (e.g. `.review/`, `AGENTS.md`, `CONTRIBUTING.md`) and anchor the diff baseline (`<base>..HEAD` plus working tree per `review-gates.md`), then execute directly to a complete draft report—do not pause for alignment approval. Follow `references/deep-audit.md` to dispatch fresh read-only, blank-context reviewer(s), then verify findings against live source and reconcile with prior PR/MR notes in the main session. Never post external comments or mutate PR state unless explicitly asked.
2. **Self-review / ship-prep (code edits or cleanup allowed)**:
   - **Align first (multi-turn is fine)**: Inspect the diff and baseline commit, restate what you will verify and trim in your own words (including references to load and proposed cleanup), and wait for approval.
   - **Execute to completion**: Apply approved cleanup/fixes and run every verification first, then dispatch fresh blank-context reviewer(s) per `references/deep-audit.md` over the anchored cumulative diff (`<base>..HEAD` plus final working tree) until the applicable gate returns `PASS` or `PASS (with notes)` (0 verified P0/P1 per `review-gates.md`, re-running verification and a fresh blank-context review after any further P0/P1 edit), and return concrete runtime evidence and a clean diff summary.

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

- **Fresh blank-context on every invocation**: Every `/tlipoca9-review` call—including follow-up rounds in the same conversation and small `<= 30`-line diffs—must delegate code inspection to fresh read-only, blank-context subagent(s). Never review solely in the current conversation context or reuse a prior reviewer subagent. Follow `review-gates.md`'s minimal clean input allowlist (anchored `<base>..HEAD` plus working tree; omit chat history, drafts, and review round counts), and reconcile fresh findings against PR/MR discussion and repo-specific context in the main session.
- Verify against the real artifact and live dependency source, never typechecks, docs, or mocks alone.
- Adjudicate every candidate finding from first principles before reporting: verify triggering conditions against live code, drop false positives, and recommend subtraction or structural boundary fixes over bolt-on patches.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
