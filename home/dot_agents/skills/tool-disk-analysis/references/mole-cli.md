# Mole CLI Reference (macOS)

Verified against Mole `1.78.0` on macOS (`arm64`). If an installed version
rejects a flag, run `mo <command> --help` and trust the live help output.

## Install

```sh
brew install mole
```

Always invoke `mo` as the normal user; never run `sudo mo ...`.

## Command matrix

| Command | Agent non-TTY invocation | Who runs real change | Undo / Trash behavior |
| --- | --- | --- | --- |
| `mo analyze --json [path...]` | Read-only JSON (JSONL for multiple paths) | Agent | Read-only |
| `mo status --json` | Read-only JSON (`--watch --interval 1s \| head -n 10` for bounded sampling) | Agent | Read-only |
| `mo history --json --limit N` | Read-only JSON (`N` in `1..200`) | Agent | Read-only |
| `mo uninstall --list` | Read-only JSON app inventory | Agent | Read-only |
| `mo clean --dry-run` | `mo clean --dry-run </dev/null 2>&1 \| cat` (writes `~/.config/mole/clean-list.txt`) | Agent | Read-only preview |
| `mo clean` | **Starts immediately with no prompt**; skips system caches unless sudo is already cached | Agent (user-level, after consent) or user terminal (full pass) | **Permanent delete**; empties `~/.Trash` unless whitelisted |
| `mo clean --external <vol>` | Preview with `--dry-run </dev/null 2>&1 \| cat` | Agent after consent | **Permanent delete** of `.DS_Store`, `._*`, `.TemporaryItems` only (never volume Trash) |
| `mo optimize --dry-run` | `mo optimize --dry-run </dev/null 2>&1 \| cat` | Agent | Read-only preview |
| `mo optimize` | **Starts immediately with no prompt**; skips admin tasks without cached sudo | Agent after consent, or user terminal | **Permanent** cache/service refresh |
| `mo purge --dry-run` | `mo purge --dry-run </dev/null 2>&1 \| cat` | Agent | Read-only preview |
| `mo purge --yes` | Removes all eligible artifacts unattended; refuses without `--yes` off a TTY | Agent only after consent to exact preview list, or user terminal (`mo purge`) for selective cleanup | **Permanent delete** of rebuildable build dirs (`target/`, `build/`, `dist/`, `.next/`) and redownloadable deps (`node_modules/`, `Pods/`, `.venv/`, `vendor/`) |
| `mo installer --dry-run` | `mo installer --dry-run </dev/null 2>&1 \| cat` (hangs in TUI if TTY is attached) | Agent | Read-only preview |
| `mo installer` | Off-TTY lists only; requires interactive selector to remove | User terminal | **Permanent delete** of `.dmg`, `.pkg`, `.iso`, `.xip`, `.zip` |
| `mo slim --dry-run` | `mo slim --dry-run </dev/null 2>&1 \| cat` | Agent | Read-only preview |
| `mo slim` | Off-TTY lists only | User terminal | Moves original universal app to Trash after verifying code signing and Gatekeeper; app updates restore Intel slice |
| `mo uninstall --dry-run <app>` | `mo uninstall --dry-run <app> </dev/null 2>&1 \| cat` | Agent | Read-only preview |
| `mo uninstall <app>` | Refuses without a terminal | User terminal | Moves app and selected leftovers to Trash (never suggest `--permanent` unless explicitly requested) |
| `mo clean --whitelist`, `mo optimize --whitelist`, `mo purge --paths` | Interactive editors | User terminal | Edits `~/.config/mole/*` |

## JSON surfaces

- **`mo analyze --json [path...]`** — Place `--json` before paths. Returns
  `{scan_status, path, overview, total_size, total_files, duration_ms, large_files[], entries[]}`
  where `large_files` holds `{name, path, size}` and `entries` holds
  `{scan_status, name, path, size, is_dir, insight, cleanable, last_access}`
  (sizes in bytes). `scan_status` is `complete`, `partial` (lower bound), or
  `unavailable` (unknown, not zero). Passing multiple paths prints JSONL; any
  failed path emits `{path, error}` and exits 1.
- **`mo status --json`** — Returns
  `{health_score, health_score_msg, cpu, memory, disks[], disk_io, network[], batteries[], thermal, top_processes[], trash_size, trash_approx, zombie_count, zombie_parents[]}`.
  `trash_approx: true` means the 2 s `~/.Trash` scan timed out or hit macOS
  Full Disk Access restrictions.
- **`mo history --json --limit N`** — Returns
  `{logs: {operations, deletions}, limit, sessions[], deletions[]}`. Sessions
  contain `{command, run_id, attribution, started_at, ended_at, items, size, operation_count, failed_tasks, actions}`
  (dry runs appear as `<command>-dry-run`). Deletions contain
  `{timestamp, mode, status, size_kb, path}` (`mode`: `permanent` or `trash`;
  `status`: `ok`, `dry-run`, or a skip/failure reason). Read `logs.deletions`
  (tab-separated) when checking history older than the 200-entry window.
- **`mo uninstall --list`** — Off a TTY, outputs a JSON array of
  `{name, bundle_id, source, uninstall_name, path, size}` (`source`: `App` or
  `Homebrew`).
- **`~/.config/mole/clean-list.txt`** — Written by `mo clean --dry-run`. Plain
  text grouped by category (`=== <Group> ===`) with `<path>  # <size>` lines.

## Uninstall and purge details

- **Uninstall arguments:** Pass `uninstall_name` from `mo uninstall --list`, or
  the full `.app` path (such as `/Applications/Slack.app`) when two apps share
  a name. Personal data under the app's own bundle identifier starts selected
  while name-matched data stays kept; `--with-data` selects all (except
  held-back browser/VM/game/App Group stores) and `--keep-data` selects none.
  Show both "Personal data to remove" and "Personal data kept" lists from the
  dry run, and ask the user to quit running apps first.
- **Purge behavior:** `mo purge` takes no path argument (`mo purge --help`
  prints scanned roots; `mo purge --paths` edits them). `--yes` skips artifacts
  with file activity within 7 days, unverified activity probes, or cloud-synced
  roots. State clearly which candidates are offline-rebuildable build outputs
  versus redownloadable dependency directories.

## Protecting paths (whitelists)

- Clean protections live in `~/.config/mole/whitelist` (one path per line; `~`
  and `$HOME` expand, `#` comments allowed, `..` rejected). Optimize
  protections live in `~/.config/mole/whitelist_optimize`.
- **If the file already exists:** append the approved path, then confirm with a
  fresh `mo clean --dry-run </dev/null 2>&1 | cat`.
- **If the file does not exist:** do **not** create it directly — creating an
  empty or minimal file replaces Mole's optional default protections. Ask the
  user to run `mo clean --whitelist` and press Enter once to materialize the
  defaults, then append and re-verify.
- An unreadable whitelist stops `clean`, `purge`, and `optimize`.

## Gotchas

- `mo clean` only removes leftovers from already-uninstalled apps; use
  `mo uninstall` for installed apps.
- Always mention in a `mo clean --dry-run` summary whether `~/.Trash` will be
  emptied or was skipped for Full Disk Access.
- Use `--debug` only when diagnosing a silent skip or no-op, not by default.
  Single-item skips and timeouts appear in `--debug` and `logs.operations`, not
  the summary; do not retry deliberate skips manually.
- Run `mo update` or `mo update --nightly` only when explicitly requested.
