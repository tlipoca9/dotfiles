# Document shapes

Disclosed artifact templates for [`technical-writing`](INSTRUCTIONS.md). Read only the section matching your artifact; every shape operates under the six Core Standards in `INSTRUCTIONS.md`.

## RFC or architecture proposal

Covers cross-team direction, system boundaries, trade-offs, and ownership before build-to-contract design specs. Keep raw benchmark matrices in a linked appendix, detailed schemas in a Design Spec, and post-decision history in an ADR.

1. **Header and TL;DR**: three to four lines stating the proposal, target teams, and decisions requested.
2. **Background and unified current architecture**: when collaborating teams lack each other's internals, walk through one shared end-to-end current-state timeline placing every team's components together rather than splitting into "for Team A / for Team B" silos.
3. **Current problems**: observable production pain points, separated from target-scale design constraints and rollout phasing.
4. **Proposed design**: architecture, core flows, isolation and authority boundaries, introducing every new module explicitly. Describe independent initiatives separately and state concrete dependency points where they meet rather than inventing meta-narratives about decoupling.
5. **Alternatives considered**: realistic options not chosen and concrete trade-offs.
6. **Impact and evidence**: expected capacity, latency, or cost impact anchored to live production baselines, with focused supporting measurements and a link to the full benchmark appendix.
7. **Ownership, rollout, and decisions needed**: team boundaries, phased delivery, and explicit options for review sign-off.

Before sharing across teams, run an **adversarial stakeholder red-team pass** as the skeptical partner architect (checking security/permission boundaries, capacity and upgrade-headroom accounting, hot-path contracts, and scope proportionality so example quotas or unbounded privilege flags do not trigger pushback), and verify external share links do not expose unrelated internal roadmaps.

## Research report

Covers how open-source projects or the industry solve a problem, comparisons of price or capability, and whether to borrow from an upstream project. Research bottom up and write top down: the conclusion comes out of the investigation and goes first in the text.

1. **Title**: the conclusion as a sentence.
2. **Summary**, one screen: the question, the answer or recommendation, and the two or three findings that carry it.
3. **Question and scope**: why the question matters now, what is in scope and what is out.
4. **Method and sources**: repositories with version or commit, documents with their date, and how each claim was checked. Prefer primary sources: official documentation, source code at its latest version, the platform's standard documents.
5. **Findings**, grouped under the outline of the investigation, each a fact linked to its evidence. Compare options in one table on the same criteria, with assumptions stated beside the numbers.
6. **Recommendations**, one item each so the reader can accept or reject them one by one: what to do, why, and the cost. Rate each 采纳, 试点, 观望, or 不采用.
7. **Alternatives**: the options not recommended and why.
8. **Open questions** for the reader to decide.
9. **Appendix**, or a linked second document: raw data and the list of sources.

A research reply that fits one screen keeps the summary, findings, and recommendations, with sources in one line. Study one representative case in depth before generalizing. Keep every section on the question asked; a finding that does not bear on it goes.

## Incident or troubleshooting report

Covers live outages, alert triage, latency or error spikes, and single-request root-cause investigations. Layer information by progressive disclosure so a colleague grasps the conclusion in 15 seconds without losing quantitative engineering detail:

1. **Conclusion (first screen)**: one plain sentence stating what triggered the incident, when, and what failed or saturated, followed by 3–4 short bullets (direct trigger and primary quantitative measure, amplification or failure condition, blast radius, running version or release attribution). State the root cause positively; keep ruled-out suspects and background noise out of the opening.
2. **Observed evidence and comparison**: choose the compact layout that fits the incident—a timeline or wave comparison table for temporal spikes (one compact value or range per cell, sample definition stated once above the table), or a stage-by-stage breakdown for a single-request or configuration bug. Separate distinct targets (such as primary vs. replica, or failing vs. control paths) and prefer direct metrics (actual call rate, latency percentiles, time or error share) over indirect proxies.
3. **Root-cause mechanism**: explain the causal chain in 2–4 crisp steps. Split concurrent paths or multi-hop write, retry, or lock flows into indented sub-bullets (one idea per bullet) so no single sentence packs multiple paths and nested parentheticals. Include structural amplifiers (schema/indexes, pool topology, retry loops, missing bounds) verified against live state. Keep unrelated background anomalies out of this section.
4. **Next actions**: 2–4 concrete, ordered items separating immediate verification or mitigation from structural follow-up. Do not restate the full narrative already given above.
5. **Evidence and coverage appendix**: keep forensic references here so body prose stays clean while remaining fully auditable:
   - Representative end-to-end traces with per-hop stage timings (plus a control trace when comparing anomalous vs. normal paths).
   - Version-locked source and configuration references (`<version>:<path>:<line>`).
   - Co-occurring secondary anomalies (with quantified share) and explicit data-coverage gaps stated as plain facts.

## Product requirements document

Covers product requirements translated from a technical design or written for product managers, operations, and stakeholders who do not read code. Translate internal names (database tables, structs, RPCs, config keys, code paths) into product concepts and observable behavior.

Open with a one-paragraph summary right under the title: what the capability is, its core model, and its primary rule or boundary. Then follow this progression (omit sections that do not apply):

1. **Background and goals**: current limitation stated as plain facts, followed by bulleted outcome-oriented goals (not implementation tasks).
2. **Applicable scenarios**: a table mapping scenario, user or business action, and default rule or tier, plus explicit scope boundaries (what is included and what reuses existing results).
3. **Core rules**: state decision order as numbered steps and calculations as plain product formulas. Follow each abstract rule with a concrete worked example (marking illustrative numbers as examples, not production defaults) and explicitly state what the rule does *not* change (invariants, non-preemption, backward compatibility).
4. **Limits, merging, and boundaries**: define each constraint separately (such as resource-level vs. account-level limits), show cross-dimension behavior in a table with examples, and list explicit non-merge boundaries.
5. **User experience and outcomes**: how users wait, query status, handle timeouts or failures, and reuse in-flight or completed work.
6. **Operations and management**: a table of configurable settings (setting, default or convention, effective scope and timing), a numbered list of supported management operations, and precedence/fallback rules when rules are added, updated, or deleted.
7. **Acceptance criteria**: a numbered table (`| ID | Scenario | Expected outcome |`) where each row is independently verifiable, covering main paths, precedence and edge cases, concurrency and failure recovery, live config changes, and compatibility with existing callers.

## Product copy

Covers page and wizard text, help text, error messages, one-line introductions of a product or component, demo narration, and promotional articles with their titles. The reader is a customer using the product.

- State the rule or effect the user sees. Implementation stays out: how the service validates, where files are installed, which API path is called.
- Cut text that does not help the current step: "next step" cards, notes that a step can be skipped and filled in later, restatements of what the user just did.
- Describe maturity and results as they are. A demo is a demo and a preview is a preview; claims stay within what the product or the footage shows.
- Introduce a third-party project by its official name and its own description, translated for a Chinese page, rather than by a summary of its features.
- Keep a level voice: no lecturing, no commands such as 请勿, no blaming the user.
- Use one term per thing, and give a button the name of the page it opens.

| Kind | Shape |
|---|---|
| Page or wizard step | A title naming the action or object, then one sentence on what the user can do there |
| Help text | The purpose in a short phrase, then the constraints the user must meet: range, default, unit |
| Error message | What happened, then what the user can do; an error code only as a diagnostic |
| One-line introduction | What it is, who it is for, and the problem it solves, in the project's own words where they exist |
| Demo narration or article | The customer's problem, the solution, then what the demo or data shows; the title names the subject first and states its real maturity |

Chinese copy addresses the reader as 你. Put a space between Chinese and Latin letters or numbers, write statistics in Arabic numerals, leave the full stop off labels, titles, input hints, and table cells, and keep exclamation marks for greetings and congratulations.

## Code review findings

Markdown, findings sorted by severity, each in this form:

```markdown
## [P1] <title naming the defect>

- 代码路径：<path relative to the repository root>:<line>
- 来源：本次引入 | 存量
- 现象：<trigger condition and impact>
- 推荐修复方向：<one or two sentences>
```

| Severity | Meaning | When to fix |
|---|---|---|
| P0 | Data loss, a security hole, or an outage on a main path | Before merge |
| P1 | Wrong behavior or a compatibility break in a supported scenario | Before release |
| P2 | An edge case, a maintainability issue, or a missing test | When convenient |

来源 is 本次引入 when the change under review introduces the defect and 存量 when the base branch already has it.
