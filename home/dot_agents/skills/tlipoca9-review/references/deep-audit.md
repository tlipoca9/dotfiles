# Deep Audit Reference

Extended checklist for `Diff Gate` (`~/.agents/standards/review-gates.md`) on large branches, architectural refactors, or multi-round review-fix loops where a single diff scan is not enough.

## 1. Commit-Trajectory Audit

Inspect `git log --reverse --stat <merge-base>..HEAD` alongside the final diff (treat each commit as an iteration round):

- Flag hot production or test files growing monotonically across `>= 3` commits.
- Flag **patch-breeding chains** (an earlier fix commit triggering a later bug or heavier workaround) and **fix-induced asymmetry** (a new guard or predicate applied to one path while sibling paths, other flag states, or runbooks stay stale).
- Inventory every newly introduced coordination or persistence mechanism (locks, leases, queues, tables, flags, background loops, custom test fakes) and ask whether existing state or a simpler design eliminates it.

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

## 5. Data & Rollout Sanity (when touched)

- **SQL / migrations / runbooks**: verify real database `EXPLAIN` and lock scope on both runtime and operational/backfill/rollback SQL; syntax pass on toy data is insufficient.
- **Flags & legacy rows**: audit always-on paths executed when new flags are OFF (default config carries full blast radius) and check compatibility against pre-existing non-canonical data.
