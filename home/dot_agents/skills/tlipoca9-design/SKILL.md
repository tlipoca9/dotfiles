---
name: tlipoca9-design
description: Clarify ambiguous goals, align domain terms and data shapes, or build a throwaway prototype before coding.
---

# `/tlipoca9-design`: Align and shape

1. **Align first (multi-turn is fine)**: Check existing code and docs first to separate confirmed facts from open choices. Restate the goal, references to load, and a concise Todo in your own words. Wait for approval.
2. **Confirm decisions before closing**: Confirm key design choices, contracts, or prototype scope as they form; execute approved exploration or prototypes cleanly without touching production code.

## References (load only what applies)

- Ambiguous requirements or terms: `~/.agents/vendor/mattpocock/references/grill-with-docs/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/domain-modeling/INSTRUCTIONS.md`
- Hard to name the problem yet: `~/.agents/vendor/pstack/references/reframe/INSTRUCTIONS.md`
- Module boundaries, types, and data shapes: `~/.agents/vendor/pstack/references/architect/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-foundational-thinking/INSTRUCTIONS.md`, `~/.agents/vendor/mattpocock/references/codebase-design/INSTRUCTIONS.md`
- Integrating a new requirement into an existing design: `~/.agents/vendor/pstack/references/principle-redesign-from-first-principles/INSTRUCTIONS.md`
- Empirical fork better settled by running code: `~/.agents/vendor/mattpocock/references/prototype/INSTRUCTIONS.md`
- Missing codebase/history facts: pull in `~/.agents/vendor/pstack/references/how/INSTRUCTIONS.md` or `~/.agents/vendor/pstack/references/why/INSTRUCTIONS.md` instead of guessing.

## Rules

- Do not edit production code during design; include pros, cons, and live code or metric evidence for every open choice, show the simplest baseline alongside heavier machinery, and cut non-essential concepts or parameters.
- Write scratch drafts and throwaway artifacts under `~/.local/state/agent-scratch/<repo-path>/<task-slug>/` (`<repo-path>` relative to `$HOME`), unless durable repo docs are explicitly requested.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
