---
name: tlipoca9-write
description: Write, reorganize, or audit human-facing docs (RFCs, design/research/incident/benchmark reports, PRDs, runbooks, tickets, copy, PRs, long technical replies) for cold readers.
---

# `/tlipoca9-write`: Cold-read technical writing

1. **Align first (multi-turn is fine)**: Confirm reader, next action, genre, and factual ledger (claims, metrics, units, baselines). Restate structure and Todo in your own words; wait for approval.
2. **Confirm stage artifacts**: For long or visual docs, finalize prose structure and body first (with diagram placeholders) before generating visuals or polishing; pause for confirmation after each major stage artifact.
3. **Execute & pass hard gates**: Draft cleanly, pass macro and visual review before prose polish, pass mechanical checks and Review Gates, and return verified output.

## Mandatory Standards

- `~/.agents/standards/engineering-principles.md`
- `~/.agents/standards/review-gates.md`

## Core Invariants

- **Background first, progressive build-up**: Always build from **current facts/background → problem → constraints & trade-offs → solution → conclusion**. Never open with bottom-line-up-front (BLUF), undefined concepts, or inverted cause-and-effect.
- **Strict causal layering & honest baselines**: Separate current pain, design constraints, and rollout phasing; attribute each gain strictly to its subsystem; keep unrelated anomalies separate. Anchor every comparison to an unmodified same-environment baseline (separating limit relaxations via ablation) or report absolute measured limits; never relabel invalid baselines.
- **Cognitive ergonomics & visual discipline**: Keep openings brief and scannable (plain short names, no nested parenthetical chains or excessive inline code formatting on ordinary words/numbers). One idea per sentence or bullet; split multi-path comparisons into indented sub-bullets or compact tables. Move file/line citations and raw captures to References/Appendix. Use single-concept diagrams with domain-accurate boundaries for multi-hop topologies, state machines, or dense flows; for system changes, pair current-state and target-state diagrams per flow.
- **Macro before micro**: Pass Stage A before touching sentence-level phrasing:
  - *Stage A (macro & visual)*: Run macro red-team (`Spec Gate` from Review Gates for architecture/design RFCs in a single pass; stakeholder red-team for other docs), plus section-by-section visual/table density check and rendered desktop (`~1280px`) and mobile (`~390px`) visual inspection for all visual docs (automated diagram checks alone are never visual sign-off). Sweep sibling assets as one set.
  - *Stage B (bounded polish & hard checks)*: Run `uv run ~/.agents/skills/tlipoca9-write/scripts/check.py <files>` (hard gate: must exit `0`), apply `unslop` phrasing cleanup (max 1–2 passes, never invent facts), then pass `Diff Gate` from Review Gates (skip if `Spec Gate` already passed with no structural edits).

## References (load only what applies)

- **Genre structures**: read `references/shapes.md` in this skill's folder.
- **AI-slop & prose cleanup (all languages; adapt English-only punctuation/casing rules and apply lexical bans to target-language equivalents)**: `~/.agents/vendor/pstack/references/unslop/INSTRUCTIONS.md`

## Rules

- State positively what a result is, covers, and establishes; cut defensive non-conclusions and untouched-item disclaimers.
- Adapt any unsupported tool or model directive in vendored references to the active runtime's native tools.
