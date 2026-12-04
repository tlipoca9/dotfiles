---
name: technical-writing
description: Write and converge any document a person reads—RFCs, design docs, PRDs, research reports, measurement and benchmark reports, diagrams, runbooks, tickets, READMEs, API descriptions, product copy, code review findings, comments, PR bodies, and long replies—so a cold reader without the conversation can understand and act on it.
---

# Technical writing

Every document is a durable engineering deliverable written for one **cold-read** colleague who arrives without the conversation, investigation, earlier drafts, or worries from the session. They open it to do one thing next: decide, align, pick up work, fill in a field, or change code. Satisfy the six **Core Standards** first; polish prose and register second.

Read [`examples.md`](examples.md) before drafting or reorganizing a document—Part 1 holds the highest-priority red lines from past corrections.

## Core standards (first priority)

These six rules govern every document type and outweigh sentence-level polish:

1. **Zero-context steady-state truth.** State current architecture, rules, scope, and constraints directly in the positive. Strip conversation-history leaks, exploration journals, _phantom rebuttals_ (arguing against proposals nobody made in the text), and _prompt echo_ (turning colloquial instructions into invented proper nouns or buzzwords).
2. **Production vocabulary.** Audit every newly introduced component, primitive, API path, config key, constant, and example against production domain naming. Replace prototype prefixes, ungrounded version suffixes (`:v2` with no shipped `v1`), hardcoded test IDs or paths, and internal struct or macro leaks.
3. **Strict causal layering and attribution.** Keep _current production pain_ (why act now), _target-scale design constraints_ (why pick mechanism X over Y), and _rollout decisions_ (why Phase 1 scopes out Z) in separate layers. State the model (who connects to whom, isolation, authority) before protocol frames or low-level mechanics; introduce every new module explicitly before using it in flows; sink source `path/to/file:line` citations, PR/MR numbers, and raw captures to a References section or appendix. Credit each gain strictly to the subsystem producing it, and place shared mechanics in a shared section.
4. **Human cognitive ergonomics.** Lower density per unit area without cutting technical rigor. Use _one diagram = one concept_ with unified visual encoding across a document set (diagrams carry topology, sequence, and contrast; prose carries rationale, bounds, and numbers without narrating every arrow). Break inline multi-path comparisons ("Path A ... whereas Path B ..."), semicolon chains, and inline numbered sequences into indented comparison sub-bullets, numbered steps, or compact tables. Layer long docs by progressive disclosure (summary or explainer → main body → collapsible or linked appendix).
5. **Honest baselines and reality anchoring.** Translate isolated numbers against live production volume, specs, or costs so a decision-maker can act. Back every before/after bar or speedup multiplier with an unmodified production baseline measured on identical hardware, separating limit or safety-guard relaxations (QoS, security guards) from architectural gains via ablation—or drop the comparison and report absolute measured limits. When a baseline is invalid, re-measure or remove it; never salvage a chart or claim by relabeling legends.
6. **Classify → sweep → gate.** When a review critique surfaces a defect, name its failure class from standards 1–5 and sweep **every sibling asset** (all Markdown files, diagram sources, chart scripts, explainers, and navigation) in one pass instead of patching locally. Close with automated gates plus a clean-context cold read.

## Steps

1. **Reader and genre.** Name the reader, their next action, and the matching row in the Artifact routing table below. For cross-team docs where teams lack each other's internals, plan one unified end-to-end current-state timeline before proposing changes. Done when reader, action, and genre are concrete; ask the user when they are not.
2. **Ledger and baselines.** List what the text must carry: results, numbers with units and conditions, decisions, open questions, next actions. Verify every comparison rests on a real same-environment production baseline (with ablation for relaxed limits) or is framed as an absolute limit. Done when the whole ledger is grounded in verified evidence.
3. **Layer and draft.** Read the matching template in [`shapes.md`](shapes.md) if the routing table points to one. Lead with the conclusion, organize by strict causal layers (model before mechanics), introduce new modules explicitly, and offload dense topology or multi-path logic into focused single-concept diagrams and structured comparisons. Done when the entire ledger is structured for a cold reader.
4. **Audit and cross-asset sweep.** Audit every in-scope file—Markdown, diagram sources, chart scripts, explainers, navigation—against all six Core Standards. If responding to a critique, classify the failure mode and sweep every sibling occurrence together. Done when zero prototype residue, phantom rebuttals, layer leaks, inline source line numbers, or cross-asset mismatches remain.
5. **Prose craft and lint.** Run `uv run <skill-dir>/scripts/technical-writing/lint.py <file>` (or stdin `-`, or a directory with `rg --files -0 <dir> -g '*.md' | xargs -0 uv run <skill-dir>/scripts/technical-writing/lint.py`; exit `0` clean, `1` hits, `2` error), then tighten phrasing against the Prose Craft principles below. Done when every lint hit is rewritten or justified by the ledger and the whole ledger stays intact.
6. **Render and cold-read gates.** For visual or multi-file sets, run diagram diagnostics (such as `archify finalize`) and rendered checks (HTTP 200, zero broken images, zero clipping or overflow). For any doc longer than a screen, pass the text alone (zero conversation context) to a subagent to list unclear terms, unexplained jumps, or defensive tone and run the language humanizer (`<skill-dir>/references/blader-humanizer/INSTRUCTIONS.md` or `<skill-dir>/references/jiji262-humanizer-chinese/INSTRUCTIONS.md`); resolve every finding inside the text while preserving the ledger. Done when all gates pass after the final edit.

## Artifact routing

Load [`shapes.md`](shapes.md) only when your artifact points to a detailed template below:

| Artifact | Reader's next action | Shape |
|---|---|---|
| RFC or cross-team architecture proposal | Align teams and stakeholders on direction, boundaries, and ownership | [`shapes.md#rfc-or-architecture-proposal`](shapes.md#rfc-or-architecture-proposal) |
| Design doc | Understand the current design | Current truth; history only where it explains the design. |
| Measurement or benchmark report | Decide what to do next | Conclusion and numbers first, grouped by category and subcategory in tables, anchored to real production baselines; long analysis and raw data in a linked second document. |
| Research report | Make a decision or pick a direction | [`shapes.md#research-report`](shapes.md#research-report) |
| Product requirements document (PRD) | Align product, ops, and engineering on behavior and acceptance without reading code | [`shapes.md#product-requirements-document`](shapes.md#product-requirements-document) |
| Runbook or rollout checklist | Execute a procedure step by step in order | Ordered by actual execution sequence (pre-checks, pre-deploy, deploy, post-deploy, verification, rollback), placing cross-phase actions where they run, with runnable commands and pass/stop criteria inline. |
| Customer or external report | Understand what happened and the current conclusion | Observed facts, verified conclusion, and remaining open checks owned by our side; do not ask the customer to collect evidence unless an assistance request was requested. |
| Ticket or requirement | Pick up the work | Background as plain facts, then goal, scope, and acceptance criteria under Markdown headings with lists. |
| API field or parameter description | Fill in the field | Purpose in one short phrase (~10 Chinese characters); constraints live in constraint attributes; implementation stays out. For Tencent Cloud YunAPI, also follow `~/.agents/skills/tencentcloud-yunapi/SKILL.md`. |
| Product copy | Use the product | [`shapes.md#product-copy`](shapes.md#product-copy) |
| Code review findings | Decide which findings to fix | [`shapes.md#code-review-findings`](shapes.md#code-review-findings) |
| README or cookbook | Run, adopt, or navigate the project | Quickest path to working output first, without leaking local machine state. |
| Code comment | Change the code safely | The durable constraint, invariant, or reason the code cannot show, usually one line. |
| Reply or status update | Know what happened | Outcome in the first sentence, then what the reader needs to act on. |

## Prose craft (second priority)

Apply these after the six Core Standards hold:

- **Curse of knowledge** (Pinker): define terms on first use; call things by their real names, never session shorthand.
- **Bottom line up front** (Minto): first sentence carries the conclusion or request; supporting detail follows by importance.
- **Classic style** (Thomas and Turner): define a result by what it covers and state scope as a plain fact rather than listing what it fails to prove or left untouched.
- **Calibrated qualifiers**: put real uncertainty inside the claim it qualifies, once, with a precise word (约, 上限, 疑似, n=5); turn open questions into concrete checks.
- **Omit needless words** (Strunk; 鲁迅; Zinsser): cut words, sentences, and sections the reader's next action does not need, keeping qualifiers that change truth value.
- **Plain words** (Orwell; 余光中): prefer specific verbs (优化了缓存命中率 over 对缓存进行了优化) and common words; cut inflated significance, slogans, and recap closers.
- **One name per concept** (Fowler): repeat the same term whenever referring to the same concept; bold at most one thing per line or paragraph.

## Register

Keep a plain, neutral engineering voice: no first-person anecdotes, feelings, or rhetorical questions, and natural sentence rhythm. Dashes, passive voice, and adverbs are fine where they are the plain choice. A lint hit or humanizer flag is a signal to reread; the reader's next action decides the fix.
