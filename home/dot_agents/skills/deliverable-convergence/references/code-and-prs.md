# Code, configs, tests, and PRs

Branch reference for [`deliverable-convergence`](../SKILL.md) when converging prototype or multi-round codebases, APIs, configs, benchmarks, and branches into production-ready steady state. Pair with `mattpocock-skills` (`code-review`, `codebase-design`, `tdd`) or `sandstorm-review` (for `agentrun/sandstorm`) when domain-specific review is needed.

## Purging prototype and exploration residue

- **Audit every newly introduced identifier.** Review all new packages, types, functions, RPC/HTTP routes, CRD fields, CLI flags, env vars, metrics, kernel/BPF maps, and annotations against the repository's **ubiquitous language** and existing naming conventions.
- **Remove experimental scars.** Strip PoC prefixes, ungrounded version suffixes (`v2` when no `v1` exists), perspective-biased or colliding names, hardcoded magic literals/easter eggs, real test-host/cluster IDs, scratch paths, unwired config fields, and debug-only endpoints.
- **Delete process-driven branches.** Remove dead feature flags, speculative dual-track shims, and fallback code kept solely for superseded exploration drafts.
- **Keep comments steady-state.** Comments document durable invariants, non-obvious external constraints, and why the current contract must hold—never session history, change journals, or rebuttals to rejected approaches.

## Strict layering and clean seams

- **One abstraction rung per function/module.** Keep orchestration and policy code readable as direct business flow and contracts; push protocol framing, bit manipulation, serialization, and low-level I/O plumbing into cohesive leaf modules.
- **Lift shared mechanics.** Move general runtime, kernel, or platform tunings into a shared layer rather than burying them inside one feature path.
- **Narrow, explicit seams.** Keep orthogonal subsystems decoupled behind small, explicit contracts instead of fusing them into one oversized abstraction or leaking internal structs across boundaries.

## Cognitive ergonomics in code

- **De-jam control flow.** Replace dense multi-branch expressions, nested conditionals, and long multi-purpose functions with guard clauses, early returns, explicit enums/state types, table-driven dispatch, and focused single-concept helpers.
- **Make entry points self-evident.** A maintainer reading a PR or package cold should see exported types, lifecycle transitions, error semantics, and ownership boundaries at the top level without chasing chains of trivial indirection.

## Honest tests and benchmarks

- **Benchmark real baselines with ablation.** Compare identical paths on matching hardware against the unmodified production baseline. Separate configuration or safety-guard relaxations (QoS, seccomp, encryption, timeouts) from algorithmic or architectural wins so every speedup is honestly attributed.
- **Test durable contracts, not scaffolding.** Keep tests focused on externally observable behavior, invariants, and regressions that survive reasonable refactoring; delete tests whose sole purpose was exercising temporary PoC scaffolding.
- **Fix causes, never labels.** When a test fails or a benchmark baseline proves invalid, fix the implementation or run the real baseline—never weaken assertions, skip failing cases, or relabel metrics to make results look green.

## Classify → sweep → gate in code

1. **Sweep the whole pattern.** When review or debugging reveals a failure mode (naming leak, unwired field, inconsistent error contract, race pattern, stale config), search the full affected scope and sibling packages/configs/docs/tests and fix every occurrence together.
2. **Inspect the final diff.** Check `git diff` / `git status` before finishing to verify zero scratch files, temporary debug helpers, ad-hoc fixtures, or unrelated edits remain.
3. **Run real gates after the final edit.** Execute unit, contract, and integration/E2E tests plus linters and static checks after the last change; report exactly what ran and what remains unverified. For large branches, run a clean-context **cold-read** review pass to catch hidden context assumptions and cross-file drift.
