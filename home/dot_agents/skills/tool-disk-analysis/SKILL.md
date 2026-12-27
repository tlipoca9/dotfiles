---
name: tool-disk-analysis
description: Analyze local macOS disk usage, preview safe cleanup, uninstall apps, and check APFS snapshots or Kiri storage via Mole (mo). Use when disk is full, auditing space hogs, or running any mo command. Excludes remote hosts.
---

# Local macOS Disk Analysis (`mo`)

Audit local macOS storage, locate space hogs, and preview safe cleanup using the
Mole CLI (`mo`) alongside macOS-native APFS and container checks. Read
[references/mole-cli.md](references/mole-cli.md) before running unfamiliar `mo`
subcommands, parsing JSON fields, uninstalling apps, or editing whitelists.

## Safety contract

1. **Read before changing.** Start with read-only inspection (`mo status --json`,
   `df`, `diskutil apfs`, `mo analyze --json`, `mo uninstall --list`,
   `mo history --json`, `kiri system df`) and `--dry-run` previews; these are
   safe without prior approval.
2. **Preview before every removal.** Run the matching `--dry-run` preview first
   and report total estimated size, largest groups, permanent vs Trash
   semantics, and skipped or protected items (always note whether `~/.Trash`
   would be emptied or was skipped due to Full Disk Access). Previews are
   snapshots and real runs rescan, so never promise an exact freed total.
3. **Explicit consent after preview.** Asking "why is my disk full?" is not
   consent. Without a TTY, `mo clean` and `mo optimize` start immediately with
   no prompt, and `mo purge --yes` deletes all eligible candidates unattended.
   Only execute a mutating command after explicit approval of that exact
   previewed scope.
4. **No `sudo`, no sandboxed deletes, no ad-hoc `rm -rf`.** Never run
   `sudo mo ...` (Mole refuses root). If a preview shows system items needing
   sudo, let the user choose between running `mo clean` / `mo optimize` in
   their own terminal (full pass) or letting the agent run user-level only —
   never both. Never execute removing commands inside a write-restricted
   sandbox (a blocked delete can exit 0 and report completion while removing
   nothing). Never widen scope beyond Mole's preview with manual `rm -rf`.

## Agent execution rules

- **Force non-TTY on preview commands.** PTY-backed agent shells trigger
  interactive TUI selectors (for example on `mo installer --dry-run`) that hang
  waiting for keypresses. Pipe non-JSON previews with `</dev/null 2>&1 | cat`.
- **Run heavy scans sequentially.** Never run `mo analyze`, `mo clean --dry-run`,
  and `mo purge --dry-run` in parallel; concurrent traversals thrash APFS
  metadata I/O and time out. Allow 2–5 minutes for `mo clean --dry-run` or
  `mo purge --dry-run` on large developer disks.
- **Drill targeted subtrees with `--json` before paths.** Bare `mo analyze --json`
  enforces a 30 s overview timeout and reports `scan_status: "unavailable"` with
  `size: 0` on large roots (`/Applications`, `~`, `~/Library`). Treat `partial`
  as a lower bound and `unavailable` as unknown (never zero); re-run
  `mo analyze --json <path>` sequentially on targeted subtrees (such as
  `/Applications`, `~/Library/Caches`, `~/Library/Application Support`,
  `~/Library/Containers`, `~/Library/Group Containers`, `~/Downloads`, or
  specific workspace directories).
- **Inspect `~/.config/mole/clean-list.txt`.** After `mo clean --dry-run`, read
  this file to break down large aggregate buckets (such as `User app cache`)
  into concrete paths and sizes before asking for consent.

## Diagnostic workflow

1. **Preflight and volume truth.** Run `mo --version`. If `mo` is missing, offer
   `brew install mole` and install only after approval. Capture capacity ground
   truth:

   ```sh
   mo status --json </dev/null
   df -h /System/Volumes/Data
   diskutil apfs list
   ```

   Record APFS container capacity, `Macintosh HD - Data` usage, and non-Data
   volume consumption (`System`, `Preboot`, `VM`, `Recovery`). Note
   `trash_approx: true` (a 2 s walk timeout or missing Full Disk Access).
2. **Check macOS non-directory blind spots.** Directory scanners miss APFS
   snapshots and container virtual storage:

   ```sh
   diskutil apfs listSnapshots /
   diskutil apfs listSnapshots /System/Volumes/Data
   tmutil listlocalsnapshots /
   ```

   `com.apple.os.update-*` or `MSUPrepareUpdate` snapshots reflect staged macOS
   updates rather than user files; note them plainly instead of recommending
   manual deletion. If `command -v kiri` succeeds, run `kiri system df` and
   defer container pruning rules to
   `~/.agents/skills/context-local-env/references/kiri/INSTRUCTIONS.md` rather
   than touching `~/.kiri` directly.
3. **Drill down and preview by intent.** Use the routing table below (see
   [references/mole-cli.md](references/mole-cli.md) for JSON fields, flags, and
   whitelist rules).

   | User intent | Read-only / preview first | Follow-up after consent |
   | --- | --- | --- |
   | "What is using my disk?" | Step 1–2, then sequential `mo analyze --json <path>` on heavy roots | Map findings to the rows below; report user data/VMs/backups without deleting |
   | "Free up space" | `mo clean --dry-run </dev/null 2>&1 \| cat` + `~/.config/mole/clean-list.txt` | `mo clean </dev/null 2>&1 \| cat` (user-level) or hand `mo clean` to user terminal (with sudo) |
   | "Clean old project builds" | `mo purge --dry-run </dev/null 2>&1 \| cat` | `mo purge --yes </dev/null 2>&1 \| cat` for full list, or hand `mo purge` to user for selective cleanup |
   | "Find old installers" | `mo installer --dry-run </dev/null 2>&1 \| cat` | Hand `mo installer` to user terminal (interactive selector) |
   | "Shrink universal apps" | `mo slim --dry-run </dev/null 2>&1 \| cat` | Hand `mo slim` to user terminal |
   | "Remove an app" | `mo uninstall --list </dev/null`, then `mo uninstall --dry-run <name> </dev/null 2>&1 \| cat` | Hand `mo uninstall <name>` to user terminal |
   | "System feels slow" | `mo status --json </dev/null` (2–3 samples or bounded `--watch`) | Offer `mo optimize --dry-run </dev/null 2>&1 \| cat` only when maintenance fits |
   | "Did Mole delete X?" | `mo history --json --limit 200 </dev/null` | Match path/prefix (read `logs.deletions` if older); no match is not proof untouched |

4. **Rank by regret and report.**
   - Lead with the conclusion: free space, APFS/Kiri blind spots, top buckets,
     and the smallest set of actions that meets the user's target (if space is
     already healthy, say cleanup is unnecessary).
   - Rank candidates by **regret, not raw size**: (1) offline-rebuildable logs,
     compiler/build caches, and obsolete extensions; (2) redownloadable package,
     container, model, and installer caches; (3) user files, active projects,
     VMs, and backups (report size and path only).
   - Keep Mole measurements separate from tool-ownership inferences. Quote
     `scan_status` (`partial`/`unavailable`) verbatim. Never sum overlapping
     `mo analyze` paths (nested directories double-count and APFS clones can
     inflate logical totals); only a `--dry-run` preview estimates reclaimable
     space.
   - Call out running tools, active workspaces, costly downloads, skipped TCC
     checks, and offer whitelist protection before any deletion.
5. **Execute (only after consent) and verify.** Run only the approved command,
   then verify with `mo history --json --limit 5 </dev/null` and
   `df -h /System/Volumes/Data`. Report removed, skipped, and failed items
   verbatim; never manually retry deliberate skips.
