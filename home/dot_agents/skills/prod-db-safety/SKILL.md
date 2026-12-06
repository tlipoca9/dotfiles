---
name: prod-db-safety
description: Safe read-only querying and production data-fix SQL authoring for live databases (shared, staging, pre-prod, and production, including read-only replicas). Use before ad-hoc SQL via CLI, kubectl exec, or temporary pods, inspecting unknown-scale tables, authoring UPDATE/DELETE runbooks, or diagnosing slow live queries. Excludes local dev/test databases.
---

# Production database safety

Treat every shared, staging, pre-prod, and production database—including read-only replicas—as live infrastructure. Even a read-only scan can exhaust IOPS, evict buffers, and spike replication lag.

Follow the gates below in order. Read [`references/engine-reference.md`](references/engine-reference.md) for MySQL / TXSQL and PostgreSQL connection flags, session timeouts, metadata queries, and troubleshooting caveats.

## Operating rules

- **Read-only replica by default**: run all ad-hoc inspection and export queries against a read-only replica whenever one exists.
- **No autonomous production writes**: produce a verified SQL runbook for human review by default. Execute `INSERT`, `UPDATE`, `DELETE`, or DDL against a live database only when explicitly authorized with bounded scope.
- **Verify every instance independently**: check schemas, column types, row counts, and indexes on each target region, cluster, or shard.
- **Branch to data-fix runbook**: whenever the task includes drafting or executing production `UPDATE`, `DELETE`, or backfill SQL, read [`references/data-fix-runbook.md`](references/data-fix-runbook.md) and satisfy every step in it.

## Gate 0 — Safe connection and timeout fuse

Configure mechanical safeguards before sending any query (exact commands in [`references/engine-reference.md`](references/engine-reference.md)):

1. Confirm the connection targets a read-only replica (`read_only` / `pg_is_in_recovery()`).
2. Enforce **both** read-only transaction mode and a statement execution timeout (start at 5s) at session startup, plus a 5s connect timeout.
3. For any temporary pod or container, record its name, register an automatic `EXIT` cleanup trap, and verify zero leftover pods after exit.
4. **Client kill stops only the client**: if a client or temporary pod exits mid-query, check the server process list and explicitly cancel any running backend query (`KILL QUERY` / `pg_cancel_backend`).

Done when the connection is verified read-only (for inspection), timeout is active in the session, and any temporary pod is tracked for cleanup.

## Gate 1 — O(1) metadata preflight

Inspect table scale, column types, and actual indexes on **the exact target instance** before reading any rows:

1. Check approximate row count and data size via zero-scan metadata (`SHOW TABLE STATUS` / `pg_class`).
2. Check exact column types (watch for `json` vs. `text` and string-vs-integer implicit casts) and all available indexes.
3. **Verify stored timestamp timezone before time-range `EXPLAIN`**: read `MIN`/`MAX` (or sample one PK row) to confirm UTC vs. local time (e.g. CST) so `EXPLAIN` does not underestimate `rows=1` due to a timezone shift.
4. Repeat for every region or cluster involved in the task.

Done when approximate row count, column types, timestamp timezone (when filtering by time), and exact index definitions are confirmed on the target instance.

## Gate 2 — `EXPLAIN` stop-the-line gate

Run `EXPLAIN` (never `EXPLAIN ANALYZE`, which executes the full scan) on every query other than a single-row primary-key or unique-key lookup before executing it. Stop and rewrite if `EXPLAIN` shows:

- **MySQL / TXSQL**: `type` is `ALL` or `index` on > 100k rows; `key` is `NULL`; estimated `rows` > 50k–100k without a bounded PK chunk; or `Using filesort` / `Using temporary` over a large estimated set.
- **PostgreSQL**: `Seq Scan` on > 100k rows; large unbounded `rows=`/`cost=`; or `Nested Loop` joining a large outer set to an unindexed inner scan.
- **Index-busters**: implicit type conversion, functions wrapping an indexed column (`DATE(created_at)`), leading wildcards (`LIKE '%foo'`), `OR` across unindexed columns, or high-`OFFSET` pagination.

Done when `EXPLAIN` confirms a bounded index plan with timeout active.

## Gate 3 — Bounded execution and unindexed-table patterns

Watch for three illusions on large tables: `LIMIT N` on an unindexed predicate still scans the full table when matches are sparse; `COUNT(*)` scans as many rows as `SELECT *`; an index in region A may be absent in region B.

When no index supports the filter—or a low-selectivity composite index still matches hundreds of thousands of rows:

1. **Point sample first**: query known PK/UK keys, or read O(1) `SELECT MIN(id), MAX(id)` and scan a small bounded slice (`id >= X AND id < X + 50000`).
2. **Bounded extraction** (on read-only replica only): use a covering time-bounded index or chunk `WHERE id >= ? AND id < ?` in 50k–200k PK increments, verifying each chunk plan with `EXPLAIN` and keeping session timeout enabled.

## Completion criteria

A live-database task is complete only when:

1. Every queried table had its size and indexes checked on that exact target instance before reading rows.
2. Every non-PK/non-UK query passed plain `EXPLAIN` with a bounded index plan and an active execution timeout.
3. Any temporary pod/container is removed and no orphaned server query remains running.
4. Any production write SQL follows every step in [`references/data-fix-runbook.md`](references/data-fix-runbook.md).
