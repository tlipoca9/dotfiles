# Review Gates

Independent read-only, blank-context verification gates, adjudicated against `~/.agents/standards/engineering-principles.md`.

## Baseline Scope

Before the first edit on a non-trivial task, anchor the target repository path(s) and starting baseline commit (`git rev-parse HEAD`, or the branch merge-base). Pass that exact cumulative range (`<base>..HEAD` plus working tree) to every review gate so convergence and collateral-damage checks evaluate the complete net change.

## Gate Tiers (Fail-Closed: Escalate on Ambiguity)

1. **Spec Gate (2 parallel blank-context reviewers)**: Required for architecture or design specs that introduce or alter cross-module contracts, data or execution models, or core lifecycles.
   - Reviewer A checks omissions, cross-document contradictions, cold-start and concurrency traps, and test blind spots.
   - Reviewer B lists core assumptions for falsification and flags accumulated workarounds that signal a flawed underlying model.
   - Output: binary `PASS` or `FAIL` against `engineering-principles.md`. Only architecture, contract, or data/execution-model blockers trigger spec revision (cap: 2 rounds, then escalate). Local implementation details move to code and test gates.
2. **Diff Gate (1 blank-context reviewer)**: Required for multi-file changes, edits exceeding 30 lines, any interface, contract, schema, or config change, or documents longer than one screen.
   - Output: binary `PASS` or `FAIL` against `engineering-principles.md`, citing exact file and line blockers (cap: 2 rounds, then escalate).
3. **Direct Check (explicit narrow scope)**: Allowed only for single-file edits of at most 30 lines with zero interface, contract, schema, or config changes. The primary agent verifies `engineering-principles.md` directly.

## Reviewer Input and Adjudication

- **Minimal clean input**: Dispatch strictly read-only reviewers and provide only the target repository path(s), baseline commit, end-state artifact or cumulative diff, and `~/.agents/standards/engineering-principles.md`. Omit chat history, drafts, and review round counts.
- **Independent adjudication**: Never accept or apply a reviewer comment at face value. Before agreeing with any finding, analyze it independently from first principles against live code: verify the failure exists, check whether the premise holds, and judge whether the suggested fix targets the root cause or adds noise. Fix only verified blockers (with full sibling sweeps across code, tests, configs, diagrams, and docs), and explicitly reject false positives, flawed premises, or out-of-scope nits with cited evidence.
