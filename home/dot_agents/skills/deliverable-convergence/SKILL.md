---
name: deliverable-convergence
description: Converge multi-round code, configs, benchmarks, PRs, and coupled code-plus-doc deliverables from iterative exploration or prototypes into cold-read, production-grade steady state. Use when graduating a PoC or prototype to production, refactoring tangled code or cross-asset deliverables for external readers, purging exploration/process leakage and prototype naming, auditing benchmarks for honest baselines, or responding to a review critique by classifying the failure mode and sweeping every sibling asset (including Chinese requests such as 全面整理, 按生产级别重写, 同类问题一并修复, 去原型残留, 去反向防御, 这属于什么问题). For pure documentation, RFC, or diagram work, use writing-skills directly; excludes trivial single-line edits and repo-specific sandstorm MR reviews (use sandstorm-review).
---

# Deliverable convergence

Every durable deliverable—code, documentation, diagrams, benchmarks, configs—must express **steady-state** production truth for a **cold-read** colleague who arrives with none of the session's exploration history. Run this workflow whenever multi-round iteration has accumulated process entropy, prototype residue, mixed abstraction layers, cognitive crowding, or shaky baselines.

## Branch pointers

Load the branch reference(s) matching the deliverable you are converging:

- Touching production code, APIs, configs, tests, benchmarks, or PRs: read [`references/code-and-prs.md`](references/code-and-prs.md).
- Touching RFCs, design docs, architecture diagrams, charts, or benchmark reports: delegate the doc branch to `writing-skills` (`technical-writing`, including its `rfc-and-diagrams.md` reference).
- Touching both (for example, code plus RFC, diagrams, and docs site): load both and sweep them together as one coupled asset set.

## Workflow (Classify → Audit → Sweep → Gate)

1. **Classify and scope.** Name the root failure class(es) from the six Convergence Axes below rather than treating the issue as a one-off typo. Inventory every sibling asset in the deliverable (code, configs, docs, diagrams, charts, summaries, navigation, tests). Done when every active failure class and every coupled asset path is listed.
2. **Audit across the six Convergence Axes.** Inspect the entire in-scope asset set against every applicable axis below and the loaded branch reference(s). Audit every newly introduced component, interface, primitive, metric, claim, and comparison for steady-state framing, production naming, layer placement, readability, and baseline integrity. Done when every instance across the scope is catalogued.
3. **Sweep every sibling asset.** Fix every occurrence of the classified pattern across all coupled files in one coherent pass—never patch only the single line or section raised in review. Keep names, contracts, numbers, and phase boundaries identical across code, configs, docs, diagrams, charts, and navigation. Done when a scope-wide search finds zero residual hits for retired names, stale contracts, or process-leaking phrases.
4. **Verify with gates.** Run every applicable automated gate after the final edit: tests, linters, zero-residue search, build and diagram diagnostics, and rendered-output checks. For cross-team docs, multi-file refactors, or high-stakes deliverables, run a clean-context **cold-read** pass via a subagent with no conversation history and resolve every ambiguity inside the deliverable itself. Done when all gates pass after the final change and the cold-read returns zero unresolved questions.

## The 6 Convergence Axes

1. **Process-free steady state.** State current architecture, behavior, contracts, and constraints directly in the positive. Remove conversation-history leaks, exploration journals, _phantom rebuttals_ (arguing against ideas nobody proposed in the deliverable), _prompt echo_ (turning colloquial instructions into invented proper nouns or buzzwords), and speculative dual-track scaffolding left over from discarded options.
2. **Production naming and prototype hygiene.** Align every new component, symbol, primitive, API path, config key, metric, constant, and example with the project's _ubiquitous language_. Replace experimental prefixes, ungrounded version suffixes (`:v2` with no shipped `v1`), colliding or perspective-biased names, hardcoded magic constants, real test-host IDs, scratch paths, internal struct or macro leaks, unwired fields, and debug-only routes.
3. **Strict layering and causal attribution.** Keep each section, diagram, and function at one abstraction rung. Separate current production pain from target-scale design constraints and rollout phasing; present the high-level model ("who connects to whom, how isolation and authority work") before implementation mechanics; push source line citations, raw dumps, and low-level plumbing to appendices or leaf modules; attribute benefits and dependencies strictly to the component that produces them.
4. **Cognitive ergonomics.** Lower information density per unit area without discarding technical rigor. Decompose dense prose walls, tangled functions, and overcrowded diagrams into _single-concept_ units; express parallel paths, branches, and multi-step flows with explicit structure (indented comparisons, ordered steps, tables, guard clauses) instead of jammed paragraphs or nested chains; introduce every new module explicitly; organize by _progressive disclosure_ (summary → core structure → collapsible or linked detail).
5. **Honest baselines and reality anchoring.** Translate isolated metrics against real production traffic, specs, or costs so a decision-maker can act. Back every "before vs. after" claim or speedup multiplier with an unmodified production baseline measured on identical hardware—or drop the comparison and report absolute measured limits. Separate configuration or safety-limit relaxations (QoS, security guards) from algorithmic or architectural gains via explicit ablation. When a baseline or check is invalid, re-measure or remove it; never mask it by relabeling legends or weakening assertions.
6. **Cross-asset consistency.** Treat code, configs, docs, diagrams, data charts, summaries, and navigation as one synchronized deliverable. A rename, contract revision, or boundary change is incomplete until every projection reflects it.

## Completion criteria

A convergence pass is complete only when:

1. Every active failure class has been named and swept across all coupled files and sibling assets—not patched locally.
2. Zero prototype names, retired contracts, hardcoded test literals, phantom rebuttals, or prompt-echo terms remain in the scope.
3. Every baseline comparison is backed by same-environment unmodified production evidence (with limit/ablation effects separated) or replaced by honest absolute measurements.
4. All applicable automated gates (tests, linters, builds, diagram/render checks) ran and passed after the final edit, and any cross-team or multi-file deliverable passed a clean-context **cold-read** check.
