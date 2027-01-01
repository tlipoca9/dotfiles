---
name: tlipoca9-goal
description: Manual two-stage /goal loop with pre-flight grill, review-fix convergence, deep-module refactor, and acceptance.
disable-model-invocation: true
---

# `/tlipoca9-goal`: Two-stage autonomous convergence protocol

Manual-only orchestration skill for unattended `/goal` execution. Confirm project parameters in Phase 0, then iterate through Stage 1 (review-fix) and Stage 2 (deep-module refactor) until final acceptance.

## Standards & References

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`
- `/tlipoca9-design` (blank-context Stage 1 & Stage 2 read-only design)
- `/tlipoca9-do` (Writer build discipline: nested deep modules, classic design patterns, public-seam behavior tests)
- `/tlipoca9-review` (fresh blank-context multi-lens audit + `Diff Gate`)
- Verbatim Designer prompts: [references/prompts.md](references/prompts.md)

## Phase 0: Pre-Flight Grill

State file: `~/.local/state/agent-scratch/<repo-path>/<task-slug>/GOAL-STATE.md` (`<repo-path>` relative to `$HOME`).

- **Resume**: Skip Phase 0 only when `GOAL-STATE.md` exists with `status: active` (never auto-resume `blocked` or `COMPLETE`), live worktree/branch/`HEAD` matches the recorded target, and the user did not ask to reconfigure. Re-read this `SKILL.md`, `references/prompts.md`, and `GOAL-STATE.md`, then resume.
- **Bootstrap / reconfigure**: Inspect live context first (worktree, branch/target branch, `task_base_commit`, `HEAD`, `git status`, discoverable open PR/MR, repo `AGENTS.md` / test / CI config, available models, free disk space). Proactively confirm parameters with the user in plain text—no `ask_question` widgets—leading each item with **one recommendation** plus brief alternatives:
  1. **Target & starting point**: worktree, branch/target branch, `task_base_commit`, PR/MR ref (if any), approved uncommitted changes (if any), and starting phase (`Stage 1` round `0..2` or direct `Stage 2`).
  2. **Model routing**: blank-context read-only **Designer**, dedicated **Writer**, and fresh blank-context **Reviewers** (cross-family where available).
  3. **Submission & review mode**: *Remote PR/MR* (commit, push, trigger remote review + fallback for large diffs) or *Local-only* (commit locally without pushing; cross-family `/tlipoca9-review` over `<task_base_commit>..HEAD`).
  4. **Verification split**: fast inner-loop checks (every round) vs parallel full convergence verification suite (Stage 2 final acceptance only), plus host policy (remote build vs local fallback).
  5. **Standing guardrails**: disk `< 10 GiB` project-scoped regenerable cache cleanup, env/proxy keepalive, protected paths/branches/envs, commit/push conventions, and optional Stage 2 cycle cap (default: **none**).
- Write `GOAL-STATE.md` (in user's language, default Chinese, `status: active`) **only after explicit user approval**, then enter the loop.

## Compaction & Subagent Discipline

- **Lean state file**: `GOAL-STATE.md` stores confirmed Phase 0 parameters, `status` (`active` | `blocked` | `COMPLETE`), current stage/round, `task_base_commit`, `HEAD`, open valid issues, and next action. Never copy this skill's prose or inline a one-off Stage 2 design plan inside `GOAL-STATE.md` (save approved Stage 2 specs as separate scratch files beside `GOAL-STATE.md`).
- **Mandatory re-read**: Re-read `SKILL.md`, `references/prompts.md`, and `GOAL-STATE.md` before every stage transition, before every Designer dispatch, and after compaction.
- **Role separation**: Orchestrator coordinates state, adjudication, git submission, and external review—never hand-implement Stage 2 phases in place and self-sign off; **Designer** (fresh blank-context read-only) designs; **Writer** implements per `engineering-principles.md` and `/tlipoca9-do` (pass `engineering-principles.md` in every Writer brief; never hand a Writer a flat batch of interacting local patches without consolidating the owning boundary first) and runs fast checks; **Reviewers** (fresh blank-context read-only) run `Spec Gate` and `/tlipoca9-review`.
- **Prompt Purity (non-negotiable)**: Pass fresh blank-context Stage 1 & Stage 2 Designers **only**: (1) worktree, branch/target branch, and `task_base_commit`, (2) *(Stage 1 only)* verbatim external review comments / open issues, and (3) the **exact verbatim prompt** from [references/prompts.md](references/prompts.md)—zero extra constraints, budgets, or pre-judgments. Answer Designer alignment questions from live code as Orchestrator without pausing for the human; enforce scope discipline and open-issue coverage during Orchestrator adjudication and `Spec Gate`.

## Two-Stage Convergence Loop

### Stage 1: Review-Fix Loop (Max 2 Rounds per Cycle; Never Terminates)

1. **External review**: Ensure current attributable changes are committed (and pushed in remote mode; never push in local-only mode) and obtain the external review verdict without double-triggering on an already-reviewed `HEAD`.
2. **Adjudicate**: Verify every review comment against live source (`engineering-principles.md` §8). Track valid issues in `open_valid_issues` and mark items closed only with code/test evidence.
3. **Route**:
   - **Zero open valid issues** OR **2 external review rounds completed in this cycle** -> transition immediately to **Stage 2** (preserving any remaining open valid issues).
   - **Otherwise (`< 2` rounds)**:
     1. Anchor clean rollback baseline `stage_baseline_commit = HEAD`.
     2. Dispatch fresh blank-context Stage 1 Designer (if the fix triggers `Spec Gate` and fails its 2-round cap, skip Writer and enter **Stage 2**).
     3. Dispatch dedicated Writer + fast inner-loop checks, then pass internal fresh blank-context `/tlipoca9-review` over `<task_base_commit>..HEAD` + working tree (governed by the **Circuit Breakers** below).
     4. If Writer produced no code changes while open issues remain, enter **Stage 2**; otherwise commit attributable changes, submit for external review, increment the Stage 1 round counter once the verdict returns, and loop.

### Stage 2: Deep-Module Refactor & Final Acceptance (Only Valid Termination Exit)

1. **Pre-check & wave split**: If a user-configured Stage 2 cycle cap is reached, hard-stop (`blocked`). Commit any Phase-0-approved dirty changes if entering Stage 2 directly, then anchor `stage_baseline_commit = HEAD`. Never mix high-risk safety/functional closure with broad subtraction in the same wave:
   - **Wave 2A (Boundary & Safety Closure — only when open functional/safety defects exist)**: close only the root-cause invariants and minimal required seams (do not bundle unrelated template/mock cleanups), verify green, and commit before running Wave 2B.
   - **Wave 2B (Pure Subtraction & Deep-Module Slimming — mandatory once behavior/safety invariants are green)**: anchor a fresh `stage_baseline_commit = HEAD`, run a fresh blank-context Stage 2 design on the stabilized code (zero new features or safety requirements), and require an explicit **Subtraction Ledger** in the approved spec (legacy glue/files to delete or unify, per-module LOC estimate, and expected net prod/test LOC change; split production subtraction and test-scaffolding subtraction into separate commits when both are large).
2. **Design & Dual Spec Gate**: Dispatch fresh blank-context Stage 2 Designer, then run 2 parallel fresh blank-context `Spec Gate` reviewers (`review-gates.md`) and verify the design covers all `open_valid_issues` (Wave 2A) or includes a verifiable **Subtraction Ledger** (Wave 2B). Respect the 2-round `Spec Gate` cap; if a design fails, discard and redesign once (2 consecutive failed Stage 2 designs -> hard-stop `blocked`). Save the approved spec as a separate scratch file.
3. **Implement, `numstat` gate & self-check**:
   - *Zero-change floor*: if the approved spec proves zero code changes are needed (with zero open issues), reuse clean `HEAD` and ensure `<task_base_commit>..HEAD` has a valid fresh `/tlipoca9-review` `PASS` (if `FAIL`, record blockers and redesign).
   - *Refactor*: dispatch Writer with the saved spec + fast checks. **Before dispatching `/tlipoca9-review` or committing**, run `git diff --numstat <stage_baseline_commit>` (plus untracked non-test files) against the saved spec: (a) if any promised deletion/unification in the **Subtraction Ledger** was skipped or Wave 2B failed to reduce LOC as planned, return to Writer to finish subtraction instead of proceeding; (b) if any new module or added production LOC exceeds `2x` the approved positive estimate, trip the circuit breaker immediately. Only after fast checks and this `numstat` gate pass, run fresh blank-context `/tlipoca9-review` over `<task_base_commit>..HEAD` + working tree (governed by **Circuit Breakers** below).
4. **Submit & final acceptance**: Submit attributable changes (push + trigger external review in remote mode; local commit + cross-family `/tlipoca9-review` in local-only mode) and increment completed Stage 2 cycles once submission succeeds.
   - **Any new valid external review comments OR any remaining open valid issue** -> reset Stage 1 round count to `0` and enter **Stage 1 Step 3** directly.
   - **Zero new valid comments on THIS Stage 2 submission itself AND all open valid issues verified closed**:
     1. Confirm blocking CI is green (when configured) and run the **full convergence verification suite in parallel** (any code-defect failure -> record in `open_valid_issues`, reset Stage 1 round count to `0`, enter **Stage 1 Step 3**).
     2. Confirm clean tree, unchanged worktree/branch/`HEAD`, and zero leaked processes/proxies/containers -> mark `GOAL-STATE.md` `COMPLETE` and emit `<!-- GOAL_COMPLETE -->`.

## Circuit Breakers & Guardrails (Mechanical, No Waivers)

- **Internal self-check cap (2 rounds)**: Enforce `review-gates.md`'s 2-round `Diff Gate` cap (only verified P0/P1 blocks; 0 P0/P1 returns `PASS` / `PASS (with notes)` without extra review rounds), `tlipoca9-review/references/deep-audit.md` §4 breakers (mechanism escalation, patch-breeding, hot-file churn), fast-check failure after Writer repair, and a `> 2x` added-production-lines check against the approved design's positive added-line estimate (tracked + untracked non-test files from `stage_baseline_commit`). Never waive the 2-round caps (external or internal) when verified P0/P1 blockers remain.
- **On breaker trip**: Stop patching, revert only Writer-owned uncommitted edits back to `stage_baseline_commit`, and diagnose impl deviation vs design flaw:
  - *Stage 1*: transition immediately to **Stage 2**.
  - *Stage 2*: allow at most **1** clean Writer retry on the same saved spec for impl deviation; on design flaw (or second failure on the same spec), restart Stage 2 blank-context design (2 consecutive failed designs -> hard-stop `blocked`).
- **Operational safety**: Write serial, read/verify parallel; check disk `< 10 GiB` before commit/push and on `no space` (clean only project-scoped regenerable caches); never commit, push, or revert unattributable/overlapping edits or after unexpected worktree/branch/`HEAD` drift.
- **Unattended autonomy**: After Phase 0 approval, never call `ask_question` for reversible technical choices. Hard-stop (`status: blocked` + root-cause/handoff summary) only on unrecoverable env/auth/review-state blockers, irreversible high-risk decisions, 2 consecutive failed Stage 2 designs, unattributable edits / Git drift, or a user-configured cycle cap.
