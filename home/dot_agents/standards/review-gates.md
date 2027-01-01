# Review Gates

Independent read-only, blank-context verification gates, adjudicated against `~/.agents/standards/engineering-principles.md`. Internal gates stay light: runnable proof (tests, probes, CI) and external review carry the authority.

## Baseline Scope

Before the first edit on a non-trivial task, anchor the target repository path(s) and starting baseline commit (`git rev-parse HEAD`, or the branch merge-base). Pass that exact cumulative range (`<base>..HEAD` plus working tree) to every review gate so convergence and collateral-damage checks evaluate the complete net change.

## Gate Tiers

1. **Diff Gate (1 blank-context reviewer, single pass)**: Use for changes affecting production runtime behavior, concurrency/state machines, public interfaces/contracts, security/auth/secrets, schemas/migrations, shared infra/CI, or large refactors.
   - Output `FAIL` **only** for verified **P0/P1** blockers (correctness, data loss, concurrency races, security/leak, or contract/rollout/rollback breakage), citing exact file and line; otherwise `PASS` or `PASS (with notes)` (P2 notes are non-blocking).
   - The author fixes verified blockers once and re-runs the checks; never loop re-reviews. Blockers that survive the fix signal a design flaw—escalate instead of patching again.
2. **Spec Review (optional, 1 blank-context reviewer, single pass, advisory)**: Run only when the user asks for one. Review architecture, contracts, and data/execution models only; settle hard-to-reverse assumptions with runnable probes against real dependencies rather than repeated paper review.
3. **Direct Check (low-blast-radius scope)**: Use for skills, prompts, routine docs/READMEs, and small isolated utilities/tests covered by deterministic automated checks (typecheck, lint, unit tests, repo gates) with zero production runtime, contract, security, or schema impact. The primary agent verifies `engineering-principles.md` and automated gates directly.

## Reviewer Input and Adjudication

- **Minimal clean input**: Dispatch strictly read-only reviewers and provide only the target repository path(s), baseline commit, end-state artifact or cumulative diff, and `~/.agents/standards/engineering-principles.md`. Omit chat history, drafts, and review round counts.
- **Independent adjudication**: Never accept or apply a reviewer comment at face value. Before agreeing with any finding, analyze it independently from first principles against live code: verify the failure exists, check whether the premise holds, and judge whether the suggested fix targets the root cause or adds noise. Fix only verified blockers (with full sibling sweeps across code, tests, configs, diagrams, and docs), and explicitly reject false positives, flawed premises, or out-of-scope nits with cited evidence.
