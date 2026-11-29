# Production data-fix SQL runbook

Use this workflow whenever drafting or executing production `UPDATE`, `DELETE`, or backfill SQL. Never run a broad unindexed `UPDATE`/`DELETE` directly on a live primary—even when a filter matches few rows, scanning a large range holds locks and stalls concurrent traffic.

## Step 1 — Per-region schema, index, and timezone check

Inspect `SHOW CREATE TABLE` / `SHOW INDEX` (or `\d+`) on **every** target region, cluster, or shard. When time predicates are involved, sample `MIN`/`MAX` of the timestamp column to verify UTC vs. local storage. Record any index, timezone, or column-type differences before finalizing the SQL for that target.

Done when every target environment's schema, indexes, and timestamp timezone are verified rather than inferred from another environment.

## Step 1.5 — Source-code invariant and write-back audit

Before mutating structured, JSON, or metadata columns, inspect the **deployed release tag's** service source code (not just local `main` or docs) for two hidden hazards:

1. **Cross-key state-machine invariants**: check every reader of the keys you plan to restore, overwrite, or delete. Restoring flag key A while clearing derived hash key B can violate downstream allocator or routing invariants that pure SQL previews never expose.
2. **Cache-first / async write-back paths**: check whether live lifecycle flows (such as resume/heartbeat workers or async DB writers) read cached objects and flush whole JSON columns back to the primary, overwriting concurrent fixes.

Done when every mutated column/key is verified against live release source code and any concurrent write-back window has a concrete post-rollout recheck plan.

## Step 2 — Extract target keys and before-image backup on the replica

Run the selection query on a **read-only replica**, not the primary:

1. If no narrow index matches the filter (or a low-selectivity composite index still spans hundreds of thousands of rows), prefer a covering time-bounded index or compute `SELECT MIN(id), MAX(id) FROM <table>;` and scan in primary-key chunks (`WHERE id >= ? AND id < ?`, 50k–200k per chunk), verifying the chunk query with `EXPLAIN` and an active timeout.
2. **All-status and multi-source completeness**: when rows can cycle between states (e.g. `PAUSED` ↔ `RUNNING`), do not scan only one resting status or trust a single partial backup table. Cross-check backup tables, logs, all non-resting active statuses, and bounded resting-status scans so cycling rows are never missed.
3. Export the exact target primary keys (or unique keys) together with the original values of every column that will be modified or deleted. Keep this export as the rollback/audit baseline.

Done when the exact list of target keys and their before-images is captured from the replica with no status-transition blind spots.

## Step 3 — Single-row Dry-Run preview

Before writing any mutation, run a single-row `SELECT` against a real target row (by primary/unique key) that computes the exact new column values side by side with the old values.

- Verify edge cases explicitly: `NULL`, empty string, empty JSON array/object (`[]`, `{}`), and fields that must remain untouched.
- For JSON/structured rewrites, confirm no unintended keys are dropped, renamed, or type-coerced.

Done when the before/after preview on a real target row matches the intended result verbatim.

## Step 4 — Author PK/UK-batched DML with idempotency, isolation, and rollback

Structure every primary `UPDATE` or `DELETE` with these safeguards:

1. **Primary-key or unique-key targeting only**: `WHERE id IN (...)` or `WHERE <unique_key> IN (...)`, verified by `EXPLAIN` to use `PRIMARY` or a unique index.
2. **Batching vs. per-entity fault isolation**: keep transactions short (100–200 rows max per statement, or **one entity per short transaction** when modifying thousands of independent entities so a single conflict/failure never rolls back healthy siblings). Estimate total wall time from per-unit RTT before rollout.
3. **Idempotency guard and drift scope**: include the expected dirty state/value in `WHERE` (or re-verify under `FOR UPDATE` in order of ascending PK) so already-fixed or concurrently modified rows are skipped instead of clobbered. Reserve strict whole-batch `plan_hash` / `expected_count` aborts for small canaries; on high-churn full-region runs, rely on per-row lock-time verification so one transient row does not abort the whole batch.
4. **Changed-column-only backup and rollback**: on wide, high-write tables, capture and restore **only the modified columns** (never overwrite untouched concurrent columns). Store backups with a `(backup_run_id, status, id)` index for reverse keyset rollback, support `on_conflict=abort|skip`, `ping(reconnect=True)` between batches on long jobs, and keep multi-store (DB + cache) rollback checkpoints readable even after DB rows become `ROLLED_BACK` so retrying failed cache invalidation stays idempotent.
5. **Lock/lag pacing**: set a short lock timeout where supported (PostgreSQL `SET lock_timeout = '2s';`, MySQL `SET SESSION innodb_lock_wait_timeout = 5;`), pause briefly between batches on busy primaries, and abort if replication lag spikes.

Done when the mutation SQL is PK/UK-indexed, bounded, idempotent, safe to roll back without clobbering concurrent columns, and verified with `EXPLAIN` on the target schema.

## Step 5 — Single-row canary

Execute the change on **one** low-risk target row first (together with any required cache invalidation in Step 6). Verify the updated database row, application logs/metrics, and live request behavior before running remaining batches.

Done when the canary row produces the expected end-to-end behavior.

## Step 6 — Downstream consistency, skip-reason verification, and straggler re-check

1. **Cache invalidation**: identify every cache layer that mirrors the modified rows (Redis—prefer non-blocking single-key `UNLINK` after DB commit for cluster safety—local process cache, CDN/projection store) and include the exact invalidation commands alongside each batch.
2. **Never trust `matched=0` alone as convergence**: when verifying via a read-only dry-run, always inspect the **`skip_reasons` breakdown** (confirm targets report `already_restored`, not `backup_row_not_found`, `status_excluded`, or lock skips).
3. **Concurrent write-back / straggler re-check**: after all batches and cache invalidations complete, wait for in-flight requests and cache TTLs to settle, then re-verify target state (for rapidly cycling entities, run a delayed second read-only check 1–2 minutes after patching) to catch rows overwritten concurrently during rollout. Patch stragglers by their exact keys using Steps 4–6.

Done when caches are invalidated, `skip_reasons` confirms genuine restoration, error/miss signals return to baseline, and delayed re-checks confirm zero stragglers remain.
