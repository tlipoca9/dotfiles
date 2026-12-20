# Database Engine Quick Reference

Disclosed reference for [`guide-prod-db-safety`](../SKILL.md) Gate 0–2 commands and engine caveats.

## MySQL 8 / TXSQL vs. PostgreSQL

| Safeguard | MySQL 8 / TXSQL | PostgreSQL |
| :--- | :--- | :--- |
| Connect read-only + timeout | `mysql --connect-timeout=5 --init-command="SET SESSION transaction_read_only=1, SESSION max_execution_time=5000;"` | `PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000' psql "connect_timeout=5 ..."` |
| In-session read-only | `SET SESSION transaction_read_only = 1;` | `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;` |
| In-session timeout | `SET SESSION max_execution_time = 5000;` or `/*+ MAX_EXECUTION_TIME(5000) */` | `SET statement_timeout = '5s';` |
| Verify replica | `SHOW VARIABLES WHERE Variable_name IN ('read_only','super_read_only');` | `SELECT pg_is_in_recovery();` |
| Table scale (O(1)) | `SHOW TABLE STATUS LIKE '<table>';` | `SELECT reltuples::bigint AS est_rows, pg_size_pretty(pg_total_relation_size(oid)) FROM pg_class WHERE relname = '<table>';` |
| Schema & indexes | `SHOW CREATE TABLE <table>\G` and `SHOW INDEX FROM <table>;` | `\d+ <table>` or `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = '<table>';` |
| Plan preflight | `EXPLAIN <sql>;` | `EXPLAIN (COSTS ON) <sql>;` |
| Check / cancel hung query | `SHOW PROCESSLIST;` → `KILL QUERY <id>;` | `SELECT pid, now()-query_start, state, left(query,120) FROM pg_stat_activity WHERE state <> 'idle';` → `SELECT pg_cancel_backend(<pid>);` |

## Temporary pod cleanup trap

```sh
trap 'kubectl -n <ns> delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1' EXIT
```

## MySQL caveats

- `max_execution_time` applies only to top-level read-only `SELECT` statements (not DML or stored routines). Always pair it with `transaction_read_only = 1` for inspection connections.
- If `PyMySQL` fails immediately during handshake with `InternalError: Packet sequence number wrong - got 80 expected 0`, check network egress before debugging MySQL; byte 4 of `HTTP/1.1 403` is `'P'` (ASCII `80`), indicating an outbound proxy rejected port `3306`.
