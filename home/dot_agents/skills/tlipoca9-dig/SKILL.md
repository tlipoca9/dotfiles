---
name: tlipoca9-dig
description: Investigate how or why code works, reproduce hard bugs, or isolate performance bottlenecks before changing code.
---

# `/tlipoca9-dig`: Investigate and root-cause

1. **Align first (multi-turn is fine)**: Restate the question or symptom in your own words with the references you plan to load and a concise Todo. Wait for approval.
2. **Execute to completion**: Once approved, investigate end-to-end without unnecessary interruptions and return with cited file/line/commit evidence or a minimal failing repro. Run `Diff Gate` from Review Gates when delivering a multi-screen investigation report.

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md` (`Diff Gate` for multi-screen reports)

## References (load only what applies)

- How a subsystem works: `~/.agents/vendor/pstack/references/how/INSTRUCTIONS.md`
- Why it was built this way (git/PR history): `~/.agents/vendor/pstack/references/why/INSTRUCTIONS.md`
- Multi-source research: `~/.agents/vendor/mattpocock/references/research/INSTRUCTIONS.md`
- Bug, flake, or regression: `~/.agents/vendor/mattpocock/references/diagnosing-bugs/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-fix-root-causes/INSTRUCTIONS.md`
- Performance or benchmarks: `~/.agents/vendor/pstack/references/benchmark-checklist/INSTRUCTIONS.md`

## Rules

- Keep production code untouched; for bugs, get a minimal reproducible failing command before proposing fixes.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
