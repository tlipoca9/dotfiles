---
name: sandstorm-review-fix-loop
description: Run iterative subtraction-first review-and-fix loops on agentrun/sandstorm branches.
disable-model-invocation: true
---

# Sandstorm review-fix loop

Optimize for **real architectural simplicity**, not patch survival. Simplify whole modules instead of layering patches, and compress commit noise at redesign or convergence boundaries.

## Operating stance

- Read [`references/subtraction-design.md`](references/subtraction-design.md) before designing fixes, [`references/subagent-briefs.md`](references/subagent-briefs.md) before dispatching clean-context subagents, and [`references/git-and-goal-mechanics.md`](references/git-and-goal-mechanics.md) before compressing local commits or exiting under `/goal`.
- **Coordinate as an architect**: keep the coordinator on a high-reasoning model, cluster related findings into module-level simplifications, and pass only triaged plans to fixers.
- **Gate exit on `P0`/`P1` and severe bloat only**: fix a `P2` only when it deletes code, simplifies a seam, or closes a concrete operational/SQL risk cheaply; defer marginal `P2` polish.
- **Respect circuit breakers**: when any breaker trips, stop adding code and present 2–3 concrete options to the user—even inside `/goal`.
- **Scoped local git history**: this workflow authorizes scoped local round commits and safe local commit compression against `<merge-base>` (never `git push`).

## Loop workflow

1. **Snapshot trajectory, align `spec.md`, & decide Pass 0.** Inspect `git log --reverse --stat <merge-base>..HEAD`, locate `spec.md`, and track a coordinator-owned cross-round ledger (commits, prod/test churn, hot files, coordination primitives, heavy test scaffolds). If `spec.md` defines `Primitive Budget` and `Accepted Boundaries` and the branch already exceeds budget or carries tangled churn, run a clean-slate Pass 0 subtraction first; on legacy/spec-less branches, present a one-page bloat ledger and proposed removals/boundaries for user sign-off before editing code. Done when baseline SHA, HEAD SHA, authority doc, hot-file sizes, and primitive counts are recorded.
2. **Run a clean-context `sandstorm-review`.** Dispatch a fresh read-only reviewer using [`references/subagent-briefs.md`](references/subagent-briefs.md) and wait via completion notification (`notifyOnFinish: true` in Paseo). Done when a draft report exists outside the repo with `P0`/`P1`/`P2` counts, commit trajectory, and subtraction candidates.
3. **Cluster, triage, and check circuit breakers.** Confirm each affected module's contract first; when `>= 2` findings tangle inside one module, merge them into one Clean-Slate Module Redesign per [`references/subtraction-design.md`](references/subtraction-design.md). Assign every cluster or finding one disposition (`subtract`, `boundary`, `invariant-fix`, `defer`) and evaluate the four Circuit Breakers below. Done when contracts, dispositions, and breakers are settled.
4. **Dispatch scoped, clean-context subtraction fixers.** Partition approved work by self-contained module / disjoint file scope (parallelize disjoint trees such as backend and `web/`; sequence contract-coupled modules). Give each fresh fixer its contract, file scope, approved items, primitive budget (default `0`), authority to stop and escalate trade-offs, required verification, and no git commit. Done when every fixer returns verified with its 5-line self-audit or escalates explicitly.
5. **Cold-read audit, commit, and compress history.** Inspect `git diff --stat` and core diffs against the Cold-Read Test, primitive budget, and Test Complexity Alarm in [`references/subtraction-design.md`](references/subtraction-design.md); confirm verification ran after the final edit, temp artifacts are gone, and `spec.md`/runbooks/comments match every approved `subtract` or `boundary`. Stage only task files for a clean round commit; follow [`references/git-and-goal-mechanics.md`](references/git-and-goal-mechanics.md) for two-stage local commit compression at Pass 0 / redesign boundaries or final convergence.
6. **Evaluate loop exit.** If the latest clean-context `sandstorm-review` reports `0 P0`, `0 P1`, and no blocking bloat, optionally run final commit compression and deliver the summary (including `<!-- GOAL_COMPLETE -->` under `/goal`). Otherwise return to Step 1 subject to the Round Cap breaker.

## Circuit breakers

Pause and present 2–3 concrete options (simplest subtraction/boundary option first) whenever any trips:

1. **Primitive Escalation**: closing a narrow edge window requires adding a coordination or persistence primitive outside budget.
2. **Patch-Breeding / Ratchet**: a new `P1` stemmed from an earlier fix round or collides with an earlier patch constraint.
3. **Hot-File Churn**: the same core prod or test file grows monotonically across `>= 3` rounds (in the coordinator ledger) or accumulates white-box test scaffolding.
4. **Round Cap**: `3` review-fix rounds complete without reaching `0 P0 / 0 P1` (unless the user raised the cap).

For unattended `/goal` stopping rules, follow [`references/git-and-goal-mechanics.md`](references/git-and-goal-mechanics.md).

## Completion or escalation output

Report concisely:
- **Outcome**: `CONVERGED` or `PAUSED (<breaker>)`.
- **Architecture & net delta**: commit trajectory (pre-compression SHA if compressed), hot-file lines, and removed/simplified vs. added.
- **Decisions**: `subtract` wins, `Accepted Boundaries`, and deferred `P2` items.
- **Verification boundary**: checks run vs. unverified (plus 2–3 concrete options when paused).
