---
name: tlipoca9-dig
description: Investigate how or why code works, reproduce hard bugs, or isolate performance bottlenecks before changing code.
---

# `/tlipoca9-dig` — Investigate & Root-Cause

1. **Align first (multi-turn is fine)**: Restate the question or symptom in your own words with the references you plan to load and a concise Todo. Wait for approval.
2. **Execute to completion**: Once approved, investigate end-to-end without unnecessary interruptions and return with cited file/line/commit evidence or a minimal failing repro.

## References (load only what applies)

- How a subsystem works: `~/.agents/vendor/pstack/references/how/INSTRUCTIONS.md`
- Why it was built this way (git/PR history): `~/.agents/vendor/pstack/references/why/INSTRUCTIONS.md`
- Multi-source research: `~/.agents/vendor/mattpocock/references/research/INSTRUCTIONS.md`
- Bug, flake, or regression: `~/.agents/vendor/mattpocock/references/diagnosing-bugs/INSTRUCTIONS.md`, `~/.agents/vendor/pstack/references/principle-fix-root-causes/INSTRUCTIONS.md`
- Performance or benchmarks: `~/.agents/vendor/pstack/references/benchmark-checklist/INSTRUCTIONS.md`

## Rules

- Keep production code untouched; for bugs, get a minimal reproducible failing command before proposing fixes.
- Write scratch artifacts under `~/.local/state/agent-scratch/<repo-path>/<task-slug>/` (`<repo-path>` relative to `$HOME`), keeping the repo clean.
- Adapt any unsupported tool or model directive in vendored references to this harness's native capabilities.
