---
name: tlipoca9-goal
description: Manual two-stage /goal loop with pre-flight grill, review-fix convergence, deep-module refactor, and acceptance.
disable-model-invocation: true
---

# `/tlipoca9-goal`: Two-stage autonomous convergence protocol

Manual-only orchestration skill for unattended `/goal` execution. Confirm project parameters in Phase 0, then iterate through Stage 1 (review-fix) and Stage 2 (deep-module refactor) until final acceptance. External review, blocking CI, and the full verification suite are the authoritative gates; internal review stays a single light pass.

## Standards & References

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md` (light single-pass `Diff Gate`)
- `/tlipoca9-design` (blank-context Stage 1 & Stage 2 read-only design)
- `/tlipoca9-do` (Writer build discipline: nested deep modules, classic design patterns, public-seam behavior tests)
- `/tlipoca9-review` (cross-family external review in local-only mode)
- Verbatim Designer prompts: [references/prompts.md](references/prompts.md)

## Phase 0: Pre-Flight Grill

State file: `~/.local/state/agent-scratch/<repo-path>/<task-slug>/GOAL-STATE.md` (`<repo-path>` relative to `$HOME`).

- **Resume**: Skip Phase 0 only when `GOAL-STATE.md` exists with `status: active` (never auto-resume `blocked` or `COMPLETE`), live worktree/branch/`HEAD` matches the recorded target, and the user did not ask to reconfigure. Re-read this `SKILL.md`, `references/prompts.md`, and `GOAL-STATE.md`, then resume.
- **Bootstrap / reconfigure**: Inspect live context first (worktree, branch/target branch, `task_base_commit`, `HEAD`, `git status`, discoverable open PR/MR, repo `AGENTS.md` / test / CI config, available models, free disk space). Proactively confirm parameters with the user in plain text—no `ask_question` widgets—leading each item with **one recommendation** plus brief alternatives:
  1. **Target & starting point**: worktree, branch/target branch, `task_base_commit`, PR/MR ref (if any), approved uncommitted changes (if any), and starting phase (`Stage 1` round `0..2` or direct `Stage 2`).
  2. **Model routing**: blank-context read-only **Designer**, dedicated **Writer**, and fresh blank-context **Reviewer** (cross-family where available).
  3. **Submission & review mode**: *Remote PR/MR* (commit, push, trigger remote review + fallback for large diffs) or *Local-only* (commit locally without pushing; cross-family `/tlipoca9-review` over `<task_base_commit>..HEAD` as the external review).
  4. **Verification split**: fast inner-loop checks (every round) vs parallel full convergence verification suite (Stage 2 final acceptance only), plus host policy (remote build vs local fallback).
  5. **Standing guardrails**: disk `< 10 GiB` project-scoped regenerable cache cleanup, env/proxy keepalive, protected paths/branches/envs, commit/push conventions, and optional Stage 2 cycle cap (default: **none**).
- Write `GOAL-STATE.md` (in user's language, default Chinese, `status: active`) **only after explicit user approval**, then enter the loop.

## Compaction & Subagent Discipline

- **Lean state file**: `GOAL-STATE.md` stores confirmed Phase 0 parameters, `status` (`active` | `blocked` | `COMPLETE`), current stage/round, `task_base_commit`, `HEAD`, open valid issues, and next action. Never copy this skill's prose or inline a design into `GOAL-STATE.md` (save approved designs as separate scratch files beside it).
- **Mandatory re-read**: Re-read `SKILL.md`, `references/prompts.md`, and `GOAL-STATE.md` before every stage transition, before every Designer dispatch, and after compaction.
- **Role separation**: Orchestrator coordinates state, adjudication, git submission, and external review—never hand-implements, never co-designs, and never appends constraints to a Designer brief; **Designer** (fresh blank-context read-only) designs; **Writer** implements per `engineering-principles.md` and `/tlipoca9-do` (pass `engineering-principles.md` in every Writer brief; never hand a Writer a flat batch of interacting local patches without consolidating the owning boundary first) and runs fast checks; **Reviewer** (fresh blank-context read-only) runs the light `Diff Gate`.
- **Prompt Purity (non-negotiable)**: Pass fresh blank-context Designers **only**: (1) worktree, branch/target branch, and `task_base_commit`, (2) *(Stage 1 only)* verbatim external review comments / `open_valid_issues`, and (3) the **exact verbatim prompt** for the active stage from [references/prompts.md](references/prompts.md). Answer Designer alignment questions from live code without pausing for the human.

## Two-Stage Convergence Loop

### Stage 1: Review-Fix Loop (Owns Correctness; Never Terminates)

1. **External review**: Ensure current attributable changes are committed (and pushed in remote mode; never push in local-only mode) and obtain the external review verdict without double-triggering on an already-reviewed `HEAD`.
2. **Adjudicate**: Verify every review comment against live source (`engineering-principles.md` §8). Track valid issues in `open_valid_issues` and mark items closed only with code/test evidence.
3. **Route**:
   - **Zero open valid issues** -> enter **Stage 2**.
   - **Open valid issues** -> run one **fix pass**: anchor `stage_baseline_commit = HEAD`, dispatch a fresh blank-context Stage 1 Designer and adjudicate its design against live code, then dispatch Writer to implement the fix with regression tests that prove it and pass fast inner-loop checks. Then:
     - **Fewer than 2 external rounds completed in this cycle** -> run the **light Diff Gate**, commit, submit for external review, increment the Stage 1 round counter once the verdict returns, and loop.
     - **2 external rounds completed in this cycle** -> commit the fix locally without submitting and enter **Stage 2** on the fixed code; the Stage 2 submission carries this fix to external review.

### Stage 2: Deep-Module Refactor & Final Acceptance (Only Valid Termination Exit)

Stage 2 always starts from code with no known open valid issues, so it refactors for elegance under a behavior lock (existing tests plus the Stage 1 regression tests) instead of closing defects.

1. **Pre-check**: If a user-configured Stage 2 cycle cap is reached, hard-stop (`blocked`). Commit any Phase-0-approved dirty changes if entering Stage 2 directly, then anchor `stage_baseline_commit = HEAD`.
2. **Design & probe**: Dispatch fresh blank-context Stage 2 Designer; adjudicate its design against live code and save it as a scratch file. When the design changes data or execution models, or relies on cross-store ordering, precision, locking, or atomicity semantics, prove those assumptions with minimal runnable probes against real dependencies before implementation—a refuted assumption sends the design back to the Designer.
3. **Implement & self-check**:
   - *Zero-change floor*: if the approved design proves zero code changes are needed, reuse clean `HEAD` and go straight to submission.
   - *Refactor*: dispatch Writer with the saved design + fast checks (planned deletions and unifications are part of the design—a Writer that skips them has not finished), then run the **light Diff Gate**.
4. **Submit & final acceptance**: Submit attributable changes (push + trigger external review in remote mode; local commit + cross-family `/tlipoca9-review` in local-only mode) and increment completed Stage 2 cycles once submission succeeds.
   - **Any new valid external review comments** -> reset Stage 1 round count to `0` and enter **Stage 1 Step 3** directly.
   - **Zero new valid comments on THIS Stage 2 submission itself**:
     1. Confirm blocking CI is green (when configured) and run the **full convergence verification suite in parallel** (any code-defect failure -> record in `open_valid_issues`, reset Stage 1 round count to `0`, enter **Stage 1 Step 3**).
     2. Confirm clean tree, unchanged worktree/branch/`HEAD`, and zero leaked processes/proxies/containers -> mark `GOAL-STATE.md` `COMPLETE` and emit `<!-- GOAL_COMPLETE -->`.

## Light Diff Gate & Circuit Breakers

- **Light Diff Gate (remote mode only; local-only mode relies on its external review)**: one fresh blank-context reviewer, one pass, over `<task_base_commit>..HEAD` + working tree, blocking only verified P0/P1 (`review-gates.md`). The Writer fixes verified blockers once and re-runs fast checks; then submit—never loop internal re-reviews, since external review verifies the fix.
- **Design-flaw breaker**: when a blocker needs a new coordination or persistence mechanism, a fix breeds new blockers, or fast checks still fail after one repair, stop patching, revert only Writer-owned uncommitted edits to `stage_baseline_commit`, and redesign with a fresh Designer of the same stage (2 consecutive failed designs in one stage -> hard-stop `blocked`).
- **Operational safety**: Write serial, read/verify parallel; check disk `< 10 GiB` before commit/push and on `no space` (clean only project-scoped regenerable caches); never commit, push, or revert unattributable/overlapping edits or after unexpected worktree/branch/`HEAD` drift.
- **Unattended autonomy**: After Phase 0 approval, never call `ask_question` for reversible technical choices. Hard-stop (`status: blocked` + root-cause/handoff summary) only on unrecoverable env/auth/review-state blockers, irreversible high-risk decisions, 2 consecutive failed designs in one stage, unattributable edits / Git drift, or a user-configured cycle cap.
