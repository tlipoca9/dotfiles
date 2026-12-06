# Git Commit Compression and `/goal` Exit Mechanics

Disclosed reference for [`sandstorm-review-fix-loop`](../SKILL.md) Step 5 (local commit compression) and Circuit Breakers (clean stopping under `/goal`).

## Two-stage local commit compression against `<merge-base>`

- **During regular convergence rounds (`R1 → R2 → R3`)**: keep one commit per fix round so the next clean-context `sandstorm-review` can observe churn slope and patch-breeding chains directly in `git log`.
- **After Pass 0 / a Clean-Slate Module Redesign, or at final convergence (Step 6)**: compress superseded commits in `<merge-base>..HEAD` into **1–3 clean logical terminal commits** (for example backend / web / docs) to remove historical noise.

Safety preconditions:

1. Confirm `git status --short` is clean (zero unrelated or unstaged edits).
2. Record the pre-compression `HEAD` SHA in your summary so history remains recoverable via reflog.
3. Run `git reset --soft <merge-base>`, then scoped `git add <paths>` and `git commit` per logical unit. Never run `git reset --hard`, `git add .`, or `git push` (pushing a compressed branch already on a remote MR requires `--force-with-lease` and refreshes MR version diffs; push only when the user explicitly asks).

## Stopping cleanly under `/goal` when a circuit breaker trips

- When an interactive question tool (such as `ask_question`) is available, call it to block for the user's choice among the 2–3 concrete options.
- In unattended `/goal` runs without interactive blocking, write the decision summary and options to a file outside the repository, report `PAUSED (<breaker>)` with the file link, and include `<!-- GOAL_COMPLETE -->` so the `/goal` harness stops cleanly instead of forcing continuation past the breaker.
