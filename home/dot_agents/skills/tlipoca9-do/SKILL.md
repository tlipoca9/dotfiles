---
name: tlipoca9-do
description: Implement agreed work at the right weight: TDD for small changes, spec and tickets for larger features.
---

# `/tlipoca9-do`: Build incrementally

1. **Align first (multi-turn is fine)**: Restate the goal, recommended weight (light vs. structured breakdown), references to load, and a concise Todo in your own words. Wait for approval.
2. **Confirm planning/breakdown artifacts**: Whenever the flow produces a planning or work-splitting artifact (plan/spec, split strategy, ordered task list), pause for confirmation after each artifact before proceeding.
3. **Execute to completion**: Anchor the target repository and baseline commit before the first edit. Run the work end-to-end without unnecessary interruptions, pass the matching tier in Review Gates before finishing, and return with passing checks and a concise summary.

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`

## References (load only what applies)

- Light path (small feature or focused fix): `~/.agents/vendor/mattpocock/references/tdd/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-sequence-verifiable-units/INSTRUCTIONS.md`
- Rewrites, migrations, or replacing internal APIs: `~/.agents/vendor/pstack/references/principle-outcome-oriented-execution/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-migrate-callers-then-delete-legacy-apis/INSTRUCTIONS.md`
- Structured path (larger or multi-session feature):
  - `~/.agents/vendor/mattpocock/references/to-spec/INSTRUCTIONS.md`
  - `~/.agents/vendor/mattpocock/references/to-tickets/INSTRUCTIONS.md`
  - `~/.agents/vendor/mattpocock/references/implement-spec/INSTRUCTIONS.md` or `~/.agents/vendor/mattpocock/references/implement/INSTRUCTIONS.md`
- Unexpected bug or unfamiliar code mid-build: pull in `~/.agents/vendor/mattpocock/references/diagnosing-bugs/INSTRUCTIONS.md` or `~/.agents/vendor/pstack/references/principle-fix-root-causes/INSTRUCTIONS.md` before patching.

## Rules

- Match process weight to task size; keep each unit verifiable and report clearly if new facts invalidate the plan.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
