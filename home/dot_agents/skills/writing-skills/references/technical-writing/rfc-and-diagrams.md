# RFCs, architecture docs, diagrams, and benchmark charts

Disclosed reference for [`technical-writing`](INSTRUCTIONS.md) when authoring or converging cross-team RFCs, multi-document architecture sets, diagrams, explainers, and benchmark reports.

## Genre and narrative entry

- **Match genre to reader action.** Keep cross-team alignment, boundaries, and decisions in an RFC; build-to-contract schemas and interfaces in a Design Spec; post-decision archive in an ADR; and raw benchmark matrices in a linked Benchmark Report appendix.
- **Unify the opening mental model.** When collaborating teams lack each other's internals, open with a brief TL;DR followed by one unified end-to-end current-state walkthrough that places every team's components on the same timeline. Derive pain points, proposed design, alternatives considered, impact, and ownership in causal order. Avoid splitting the overview into "for Team A / for Team B" silos or opening with raw benchmark tables before establishing context.
- **Present independent initiatives cleanly.** Describe two distinct projects separately and state concrete dependency points where they intersect; avoid inventing meta-narratives ("dual-track decoupling", "zero dependency on X") to explain away an earlier draft's coupling.

## Strict layering in architecture prose

- **Separate the three causal rungs.** Keep _current production pain_ (why act now), _target-scale design constraints_ (why choose mechanism X over Y), and _rollout decisions_ (why Phase 1 scopes out Z) in separate sections instead of mixing them in one bullet list.
- **Attribute gains strictly.** Credit each resource, latency, or operational gain only to the subsystem that produces it; place shared/platform optimizations in a common section rather than burying them inside one feature subsection.
- **Model before mechanics.** Explain who connects to whom, how isolation holds, and who owns authority in plain language before introducing protocol frames, socket paths, or syscall parameters.
- **Sink code archaeology.** Move source file/line citations (`path/to/file:line`), PR/MR numbers, and raw command captures out of architecture prose into a References/Sources section or linked appendix.
- **Introduce every new module.** Give each newly added service, daemon, CRD, or primitive an explicit introduction (name, owner, role, contract) before referencing it in flows or diagrams.

## Visual and structural ergonomics

- **One diagram = one concept.** When a document grows dense, add more focused low-text diagrams instead of stripping rigor or cramming topology, control flow, and failure modes into one spider-web diagram.
- **Encode visually, complement verbally.** Keep color and shape semantics identical across the entire diagram set (one palette per team or plane, highlight color for bottlenecks or deltas). Let diagrams carry topology, sequence, and contrast; let prose carry rationale, bounds, and numbers without narrating every arrow.
- **De-jam inline branches.** Split inline "Path A ... whereas Path B ...", semicolon-chained capabilities, and inline `1 → 2 → 3 → 4` chains into indented comparison sub-bullets, numbered steps, or compact tables.
- **Layer reading depth.** Use progressive disclosure: top-level takeaway or 1-minute explainer → main RFC/doc → collapsible reference drawers or linked appendices.

## Honest benchmarks and charts

- **Translate isolated numbers.** Pair raw throughput and latency numbers with live production volume, instance specs, and existing bottlenecks so stakeholders see capacity, latency, and cost impact directly.
- **Eliminate strawman baselines.** Audit every "before" bar and speedup multiplier:
  - Replace prototype-draft baselines ("initial unoptimized draft") and test-harness bottlenecks (mock gateways) with unmodified production baselines measured on identical hardware—or remove the comparison bar and show absolute measured limits.
  - Separate limit or safety-guard relaxations (disabling default QoS throttling, relaxing security guards) from pure architectural or algorithmic improvements via explicit ablation.
  - When removing a prototype tag from a chart legend, never disguise it as "pre-optimization baseline"; either run the real baseline or redesign the chart as an absolute capability profile.

## Cross-asset verification gates

Run all applicable gates after the final edit across the full doc set:

1. **Zero-residue sweep:** grep across all Markdown files, diagram sources, chart scripts, explainers, and site navigation for retired prototype names, stale endpoints, phantom-rebuttal phrases, prompt-echo terms, and inline source line numbers.
2. **Prose and diagram diagnostics:** run `lint.py` (exit 0) and diagram build checks (`archify finalize` zero diagnostics when Archify is used).
3. **Rendered inspection:** build the site or deliverable and verify live routes (HTTP 200), rendered images (zero broken assets), and layout (zero text clipping or horizontal overflow).
4. **Cold-read pass:** hand the finished document alone (without chat context) to a clean-context subagent to flag unclear terms, unexplained jumps, or defensive tone; resolve every hit in the source and re-run gates.
