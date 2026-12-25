---
name: context-local-env
description: Router over this Mac's local runtimes. Use before choosing or building with local containers (Kiri, Docker CLI, Compose, Docker SDKs, Testcontainers) or diagnosing Kiri connection/disk issues. Excludes remote/cloud hosts.
---

# Local machine environments

Each **sub-skill** describes one runtime on this machine and lives in `references/<name>/` with its entry point at `references/<name>/INSTRUCTIONS.md`. All are hand-written (listed under `local` in `sources.json`), so they hold this machine's actual setup rather than generic advice.

## Running a sub-skill

1. Pick every sub-skill below whose trigger matches the task.
2. Read its `INSTRUCTIONS.md` in full and follow it. Links and paths inside resolve from that file's folder; `<skill-dir>` means this router's folder.
3. Done when the sub-skill's own completion criterion is met.

| Sub-skill | Reach for it when |
|---|---|
| [`kiri`](references/kiri/INSTRUCTIONS.md) | Any local container work: builds, runs, Compose, Docker-compatible SDKs, Testcontainers, or Kiri daemon, connection, and disk-space failures |

## Updating

When the machine's setup changes, edit the affected `INSTRUCTIONS.md` directly. To add a runtime, write `references/<name>/INSTRUCTIONS.md`, list `<name>` under `local` in `sources.json`, add its row above, then run `node ~/.agents/scripts/sync-router-skill.ts --lint` from this skill's folder until it exits 0.
