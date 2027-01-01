---
name: tlipoca9-design
description: Clarify ambiguous goals, align domain terms and data shapes, or build a throwaway prototype before coding.
---

# `/tlipoca9-design`: Align and shape

1. **Align first (multi-turn is fine)**: Check existing code and docs first to separate confirmed facts from open choices. Restate the goal, references to load, and a concise Todo in your own words. Wait for approval.
2. **Confirm decisions before closing**: Confirm key design choices, contracts, or prototype scope as they form; execute approved exploration or prototypes cleanly without touching production code. Before finalizing data/execution-model or cross-store decisions, prove the critical assumptions with minimal runnable probes against real dependencies (run `Spec Review` from Review Gates only when the user asks).

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`

## References (load only what applies)

- Ambiguous requirements or terms: `~/.agents/vendor/mattpocock/references/grill-with-docs/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/domain-modeling/INSTRUCTIONS.md`
- Hard to name the problem yet: `~/.agents/vendor/pstack/references/reframe/INSTRUCTIONS.md`
- Module seams, interfaces, and data shapes: `~/.agents/vendor/pstack/references/architect/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-foundational-thinking/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/codebase-design/INSTRUCTIONS.md`
- Integrating a new requirement into an existing design: `~/.agents/vendor/pstack/references/principle-redesign-from-first-principles/INSTRUCTIONS.md`
- Empirical fork better settled by running code: `~/.agents/vendor/mattpocock/references/prototype/INSTRUCTIONS.md`
- Missing codebase/history facts: pull in `~/.agents/vendor/pstack/references/how/INSTRUCTIONS.md` or `~/.agents/vendor/pstack/references/why/INSTRUCTIONS.md` instead of guessing.

## Rules

- Do not edit production code during design. Target the clean end-state up front—nested deep modules with classic design patterns as skeleton, narrow interfaces, and boundary invariants that absorb whole classes of defects—rather than deferring structure to later refactors.
- Lead each open choice with one clear recommendation backed by live code or metric evidence, alongside the simplest baseline and explicit trade-offs.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
