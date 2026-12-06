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
2. **Production vocabulary.** Audit every newly introduced component, primitive, API path, config key, constant, and example against production domain naming. Replace prototype prefixes, ungrounded version suffixes (`:v2` with no shipped `v1`), hardcoded test IDs or paths, and internal struct or macro leaks. When describing product actions or states in prose, keep confirmed domain terminology or the literal API/operation name rather than substituting a looser generic ops word with a different meaning.
3. **Strict causal layering and attribution.** Keep _current production pain_ (why act now), _target-scale design constraints_ (why pick mechanism X over Y), and _rollout decisions_ (why Phase 1 scopes out Z) in separate layers. State the model (who connects to whom, isolation, authority) before protocol frames or low-level mechanics; introduce every new module explicitly before using it in flows; sink source `path/to/file:line` citations, PR/MR numbers, and raw captures to a References section or appendix. Credit each gain strictly to the subsystem producing it, place shared mechanics in a shared section, and keep unrelated background anomalies out of the primary causal mechanism (quantify and list them separately in scope or an appendix).
4. **Human cognitive ergonomics.** Lower density per unit area without cutting technical rigor.
   - **Scannable opening**: Keep opening conclusions to 2–4 short bullets—never a dense paragraph wall or nested parenthetical acronym expansions; move long expansions into a collapsible glossary or first detailed body use.
   - **Clean visual rhythm**: Reserve inline backticks for literal paths, identifiers, API routes, config keys, annotations, and code—not ordinary component names or plain numbers (avoid backtick zebra-striping). Keep each sentence or bullet to one clear idea and state each fact once at its own layer rather than repeating the same narrative across sections. Keep table cells short and scannable; split multi-sentence cells, inline multi-path comparisons ("Path A ... whereas Path B ..."), semicolon chains, and inline numbered sequences into indented sub-bullets, numbered steps, or compact tables.
   - **Diagram-backed dense sections**: Use _one diagram = one concept_ with unified visual encoding across a document set (diagrams carry topology, sequence, and contrast; prose carries rationale, bounds, and numbers without narrating every arrow). Any section explaining multi-hop topology, state transitions, multi-party protocols, or >=3-way trade-offs—or running two+ screens of dense prose—needs a focused diagram whose visual shapes match the domain (physical boundaries instead of floating concept boxes, accurate semantic icons/legends, zero-baseline axes on charts). Layer long docs by progressive disclosure (summary or explainer → main body → collapsible or linked appendix).
5. **Honest baselines and reality anchoring.** Translate isolated numbers against live production volume, specs, or costs so a decision-maker can act. Prefer direct measurements (actual rate, latency percentiles, time or error share) over indirect proxies; when a proxy metric must stand in for an upstream event, state the causal mapping once before citing its numbers. Back every before/after bar or speedup multiplier with an unmodified production baseline measured on identical hardware, separating limit or safety-guard relaxations (QoS, security guards) from architectural gains via ablation—or drop the comparison and report absolute measured limits. When a baseline is invalid, re-measure or remove it; never salvage a chart or claim by relabeling legends.
6. **Macro-first review → classify → sweep → gate.** Prevent zoom-in tunnel vision by running review in two strict stages—never polish capitalization, commas, or phrasing until Stage A passes:
   - **Stage A (wide-angle macro & visual)**: (a) _Adversarial stakeholder red-team_—cold-read as the skeptical partner architect, security reviewer, or approver to surface the top 3–5 structural objections (security/governance loopholes, quota/capacity accounting gaps, missing hot-path contracts, unaddressed tail anomalies, or external share leaks); (b) _Information architecture & density scan_—verify first-screen readability, section-by-section diagram coverage, table cell density, and navigation completeness; (c) _Rendered visual verification_—for any doc with diagrams, charts, or web views, inspect actual desktop (`~1280px`) and mobile (`~390px`) rendered captures (diagram clarity/axes/legends/bounds, table wrapping, typography, contrast, overflow, default theme). Passing `.md` lint or geometric `archify finalize` alone is never visual sign-off.
   - **Stage B (bounded micro polish)**: Run `lint.py` and at most **1–2** cold-read prose/humanizer passes. Never run 5+ repetitive micro-polishing loops, which narrow attention onto nitpicks while hiding structural defects.
   - **Classify → sweep → gate**: Whenever a review critique surfaces a defect, name its failure class from standards 1–6 and sweep **every sibling asset** (all Markdown files, diagram sources, chart scripts, explainers, navigation, share exports, and any coupled code, config, or benchmark baselines) in one pass instead of patching locally.

## Steps

1. **Reader and genre.** Name the reader, their next action, and the matching row in the Artifact routing table below. For cross-team docs where teams lack each other's internals, plan one unified end-to-end current-state timeline before proposing changes. Done when reader, action, and genre are concrete; ask the user when they are not.
2. **Ledger and baselines.** List what the text must carry: results, numbers with units and conditions, decisions, open questions, next actions. Verify every comparison rests on a real same-environment production baseline (with ablation for relaxed limits) or is framed as an absolute limit. Done when the whole ledger is grounded in verified evidence.
3. **Layer and draft.** Read the matching template in [`shapes.md`](shapes.md) if the routing table points to one. Lead with a scannable bulleted conclusion, organize by strict causal layers (model before mechanics), introduce new modules explicitly, and offload dense topology or multi-path logic into focused single-concept diagrams and compact comparisons. Done when the entire ledger is structured for a cold reader.
4. **Stage A — Macro red-team, density & cross-asset sweep.** Before any sentence-level polishing, run: (a) a zero-context adversarial red-team pass in the actual partner/reviewer persona to expose structural, security, capacity, or contract loopholes; (b) a section-by-section diagram coverage, table-density, navigation, and external-isolation check; and (c) a cross-asset sweep of every sibling file (Markdown, diagram JSONs, chart scripts, explainers, navigation, share bundles) for any defect class found. Done when macro objections, missing diagrams, bloated tables, and cross-asset mismatches are resolved.
5. **Stage B — Structural lint & bounded prose craft (1–2 passes max).** Run `uv run <skill-dir>/scripts/technical-writing/lint.py <file>` (or stdin `-`, or a directory with `rg --files -0 <dir> -g '*.md' | xargs -0 uv run <skill-dir>/scripts/technical-writing/lint.py`; exit `0` clean, `1` hits, `2` error), then tighten phrasing against the Prose Craft principles below without degrading first-screen scannability. Done when every lint hit is rewritten or justified by the ledger and the whole ledger stays intact.
6. **Rendered visual & cold-read gates.** For visual or multi-file sets, run automated diagnostics (`archify finalize`, HTTP 200, zero broken images/overflow) **and** inspect rendered desktop + mobile captures (or delegate pixel inspection to a subagent returning text-only findings) before claiming visual quality. For any doc longer than a screen, run **1–2** clean-context cold-read + language-humanizer passes (`<skill-dir>/references/blader-humanizer/INSTRUCTIONS.md` or `<skill-dir>/references/jiji262-humanizer-chinese/INSTRUCTIONS.md`)—stop once clean instead of looping endlessly. Done when Stage A, Stage B, and visual gates all pass after the final edit.

## Artifact routing

Load [`shapes.md`](shapes.md) only when your artifact points to a detailed template below:

| Artifact | Reader's next action | Shape |
|---|---|---|
| RFC or cross-team architecture proposal | Align teams and stakeholders on direction, boundaries, and ownership | [`shapes.md#rfc-or-architecture-proposal`](shapes.md#rfc-or-architecture-proposal) |
| Design doc | Understand the current design | Current truth; history only where it explains the design. |
| Measurement or benchmark report | Decide what to do next | Conclusion and numbers first, grouped by category and subcategory in tables, anchored to real production baselines; long analysis and raw data in a linked second document. |
| Incident or troubleshooting report | Understand the root cause, blast radius, and next action | [`shapes.md#incident-or-troubleshooting-report`](shapes.md#incident-or-troubleshooting-report) |
| Research report | Make a decision or pick a direction | [`shapes.md#research-report`](shapes.md#research-report) |
| Product requirements document (PRD) | Align product, ops, and engineering on behavior and acceptance without reading code | [`shapes.md#product-requirements-document`](shapes.md#product-requirements-document) |
| Runbook or rollout checklist | Execute a procedure step by step in order | Ordered by actual execution sequence (pre-checks, pre-deploy, deploy, post-deploy, verification, rollback), placing cross-phase actions where they run, with runnable commands and pass/stop criteria inline. |
| Customer or external report | Understand what happened and the current conclusion | Observed facts, verified conclusion, and remaining open checks owned by our side; do not ask the customer to collect evidence unless an assistance request was requested. |
| Ticket or requirement | Pick up the work | Background as plain facts, then goal, scope, and acceptance criteria under Markdown headings with lists. |
| API field or parameter description | Fill in the field | Purpose in one short phrase (~10 Chinese characters); constraints live in constraint attributes; implementation stays out. For Tencent Cloud YunAPI, also follow `~/.agents/skills/tencentcloud-skills/references/yunapi/INSTRUCTIONS.md`. |
| Product copy | Use the product | [`shapes.md#product-copy`](shapes.md#product-copy) |
| Code review findings | Decide which findings to fix | [`shapes.md#code-review-findings`](shapes.md#code-review-findings) |
| README or cookbook | Run, adopt, or navigate the project | Quickest path to working output first, without leaking local machine state. |
| Code comment | Change the code safely | The durable constraint, invariant, or reason the code cannot show, usually one line. |
| Reply or status update | Know what happened | Outcome in the first sentence, then what the reader needs to act on. |

## Prose craft (second priority)

Apply these after the six Core Standards hold:

- **Curse of knowledge** (Pinker): define terms on first detailed body use (or in a collapsible glossary)—never cram multi-word parenthetical expansions into an opening conclusion; call things by their real names, never session shorthand.
- **Bottom line up front** (Minto): first sentence carries the conclusion or request; supporting detail follows by importance.
- **Classic style** (Thomas and Turner): define a result by what it covers and state scope as a plain fact rather than listing what it fails to prove or left untouched.
- **Calibrated qualifiers**: put real uncertainty inside the claim it qualifies, once, with a precise word (约, 上限, 疑似, n=5); turn open questions into concrete checks.
- **Omit needless words** (Strunk; 鲁迅; Zinsser): cut words, sentences, and sections the reader's next action does not need, keeping qualifiers that change truth value.
- **Plain words** (Orwell; 余光中): prefer specific verbs (优化了缓存命中率 over 对缓存进行了优化) and common words; cut inflated significance, slogans, and recap closers.
- **One name per concept** (Fowler): repeat the same term whenever referring to the same concept; bold at most one thing per line or paragraph.

## Register

Keep a plain, neutral engineering voice: no first-person anecdotes, feelings, or rhetorical questions, and natural sentence rhythm. Dashes, passive voice, and adverbs are fine where they are the plain choice. A lint hit or humanizer flag is a signal to reread; the reader's next action decides the fix.
