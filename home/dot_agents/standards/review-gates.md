# Review Gates

Independent read-only, blank-context verification gates, adjudicated against `~/.agents/standards/engineering-principles.md`.

## Baseline Scope

Before the first edit on a non-trivial task, anchor the target repository path(s) and starting baseline commit (`git rev-parse HEAD`, or the branch merge-base). Pass that exact cumulative range (`<base>..HEAD` plus working tree) to every review gate so convergence and collateral-damage checks evaluate the complete net change.

## Gate Tiers (Tiered by Blast Radius; Fail-Closed on Verified P0/P1)

1. **Spec Gate (2 parallel blank-context reviewers)**: Required only for high-blast-radius architecture or design specs (distributed state machines, concurrency/lifecycle/failover, cross-module/service contracts, data/schema/migration models, or core refactors). Skip for routine docs, skills, prompts, and isolated utilities.
   - Reviewer A checks omissions, cross-document contradictions, cold-start and concurrency traps, and test blind spots.
   - Reviewer B lists core assumptions for falsification and flags accumulated workarounds that signal a flawed underlying model.
   - Output: `PASS`, `PASS (with notes)` (0 P0/P1), or `FAIL` (verified P0/P1 architecture, contract, or data/execution-model blockers only; strict cap: 2 rounds, then escalate). Local implementation details move to code and test gates.
2. **Diff Gate (1 blank-context reviewer)**: Required for changes affecting production runtime behavior, concurrency/state machines, public interfaces/contracts, security/auth/secrets, schemas/migrations, shared infra/CI, or large refactors.
   - **Severity floor**: Output `FAIL` **only** for verified **P0/P1** blockers (correctness, data loss, concurrency races, security/leak, or contract/rollout/rollback breakage), citing exact file and line. When 0 P0/P1 blockers exist, output `PASS` or `PASS (with notes)`—P2 suggestions are non-blocking and handled inline by the primary agent without re-running Diff Gate.
   - **Strict cap**: 2 rounds; if P0/P1 blockers persist after 2 rounds, stop patching in place and escalate.
3. **Direct Check (low-blast-radius scope)**: Use for skills, prompts, routine docs/READMEs, and small isolated utilities/tests covered by deterministic automated checks (typecheck, lint, unit tests, repo gates) with zero production runtime, contract, security, or schema impact. The primary agent verifies `engineering-principles.md` and automated gates directly (at most 1 optional non-blocking sanity pass—never enter multi-round `FAIL` loops on prose).

## Reviewer Input and Adjudication

- **Minimal clean input**: Dispatch strictly read-only reviewers and provide only the target repository path(s), baseline commit, end-state artifact or cumulative diff, and `~/.agents/standards/engineering-principles.md`. Omit chat history, drafts, and review round counts.
- **Independent adjudication**: Never accept or apply a reviewer comment at face value. Before agreeing with any finding, analyze it independently from first principles against live code: verify the failure exists, check whether the premise holds, and judge whether the suggested fix targets the root cause or adds noise. Fix only verified blockers (with full sibling sweeps across code, tests, configs, diagrams, and docs), and explicitly reject false positives, flawed premises, or out-of-scope nits with cited evidence.
