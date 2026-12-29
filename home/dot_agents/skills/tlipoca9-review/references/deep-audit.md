# Deep Audit Reference

Extended checklist and multi-lens sharding guide for `Diff Gate` (`~/.agents/standards/review-gates.md`) and read-only PR/MR reviews on large branches, architectural refactors, or multi-round review-fix loops where a single diff scan is not enough.

## 1. Scale-Triggered Multi-Lens Sharding

Decide which of the four lenses below apply to the change before dispatching reviewers (each lens applies when the diff touches its named surface):

- **Focused** (`< 20` non-test code files and `< 3` applicable lenses, or only `1` applicable lens): dispatch **1 fresh read-only, blank-context reviewer** covering all applicable lenses (this also satisfies `Diff Gate` in `~/.agents/standards/review-gates.md`; explicit `/tlipoca9-review` calls never fall back to in-session `Direct Check` or reuse a prior reviewer subagent).
- **Large** (`>= 20` non-test code files or `>= 3` applicable lenses, with `>= 2` applicable lenses): anchor the diff, commit trajectory, and repo-local review rules (e.g. `.review/`, `AGENTS.md`) first, then fan out **one fresh parallel read-only, blank-context auxiliary lens reviewer per applicable lens** (never reusing a prior round's subagent; these supplement, and do not replace, the single independent `Diff Gate` verdict in `~/.agents/standards/review-gates.md`). Synthesize in the main session: verify every finding against live source, deduplicate, reconcile against prior PR/MR notes, drop false positives, and frame fixes around subtraction or deeper module boundaries rather than local patches.

### Lens A: Production Scale & Hot-Path Subtraction *(applies to request/event hot paths, loops, batching, caching, or added infra)*

- **Scale envelope arithmetic**: substitute realistic peak QPS, replica count, partition count, batch size, pool size, and payload limits directly into loops, queues, timeouts, and connection pools (`pool * replicas`, `batch * RTT`, `slots / partitions`, scan window bounds).
- **Hot-path write amplification & premature machinery**: explicitly list every added write, lock, cache, batcher, queue, background loop, flag, or extra table/DB on hot paths. Challenge whether existing infrastructure, native DB/SDK behavior, or a simpler design eliminates it.

### Lens B: Operational Lifecycle & Blast Radius *(applies to flags, schemas/migrations, wire/persisted formats, shared infra, or SQL/runbooks)*

Trace the change across all five operational phases:

1. **Default-OFF / always-on path**: verify no unbudgeted new DB/RPC/network hits, errors, or behavior regressions relative to baseline when new feature flags are OFF or new tables/keys are empty (and enforce zero hits where the contract requires it).
2. **Gradual rollout & mixed-version coexistence**: check wire/JSON/schema forward and backward compatibility (avoid closed-world schema checks that block adding columns/tables ahead of rollout), compatibility with pre-existing non-canonical data, migration version ordering against target branch head, and cross-replica version/clock/lease skew.
3. **Emergency rollback**: verify whether writing new entity types, keys, or states into shared queues, caches, or tables poisons older binaries on rollback.
4. **Shared infrastructure pollution**: catch unintended edits to global HTTP transports, shared pools, common workers, or locks held across unrelated tenants.
5. **SQL, migrations & runbooks**: verify real database `EXPLAIN` and lock scope on both runtime and operational/backfill/rollback SQL; syntax checks on toy data are insufficient.

### Lens C: Concurrency, Noisy-Neighbor & Dependency Source *(applies to concurrency, state machines, retries/quotas, or critical SDK/framework integration)*

- **Read live dependency and framework source**: do not trust docs or surface wrappers for critical SDKs, drivers, or HTTP/RPC frameworks. Verify close/shutdown races, non-retriable error handling, reconnect loops, validation hook reachability, and default buffer/timeout behavior in the pinned dependency source.
- **Adversarial isolation & state-machine probes**: test whether one failing tenant or hot key can exhaust shared retry/write budgets, cause head-of-line blocking on retry/sweeper queues, leave side effects before admission validation, or lose state across partial failures and replays.

### Lens D: Spec, Commit Trajectory & Test Reality *(always applicable)*

- **Contract closure**: verify requirements, error codes, and docs/OpenAPI against actual code (check for unrequested behavior changes and partial fixes); leave reconciliation with prior PR/MR comments to the main session.
- **Commit-trajectory audit**: inspect `git log --reverse --stat <base>..HEAD` alongside the cumulative diff (treating each commit as an iteration round):
  - Flag hot production or test files growing monotonically across `>= 3` commits.
  - Flag **patch-breeding chains** (an earlier fix triggering a later bug or heavier workaround) and **fix-induced asymmetry** (a new guard applied to one path while sibling paths, other flag states, or runbooks stay stale).
- **Test reality**: catch tests that bypass real production wiring, silently pass when key guards are deleted, or depend on wall-clock sleeps.

## 2. Cold-Read Test & Test Simplicity Litmus

A module passes readability only when a cold reader can confirm all three:

1. **Minimal working set (`<= 2` hops)**: trace entry → authoritative state → failure fallback in at most 2 indirection hops without reading unrelated modules.
2. **Bounded state combinations**: no core path juggles `>= 3` interacting flags, modes, versions, or fences at once.
3. **15–30 line black-box test litmus**: if a core invariant cannot be proven cleanly by a 15–30 line black-box or table-driven test, simplify the production seam first rather than piling on mocks or private-state hooks. Fold new regression cases into existing table-driven tests when possible.

## 3. Honest Operational Limits

Before adding runtime machinery to close a rare operational, crash, or toggle edge window already bounded by a short TTL or deployment order, ask whether the guarantee is truly required. When the window is narrow and operationally bounded, document that operational limit explicitly (and align overstated comments/runbooks) instead of stacking extra state or locks.

## 4. Multi-Round Circuit Breakers

During iterative review-fix loops, pause immediately and present one clear recommendation (simplest subtraction or explicit limit first) with trade-offs whenever any breaker trips:

1. **Mechanism escalation**: fixing an edge window requires adding an unbudgeted coordination or persistence mechanism.
2. **Patch-breeding**: a new blocker stemmed from an earlier fix round or collides with a prior patch constraint.
3. **Hot-file churn**: the same core prod or test file grows across `>= 3` rounds or accumulates white-box test helpers.
4. **Round cap**: the review gate's `2`-round cap finishes without reaching `PASS`.
