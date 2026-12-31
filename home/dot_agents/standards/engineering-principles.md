# Engineering Principles

1. **Naming and cold-reader clarity**
   - Give each concept one plain name whose scope and ownership are obvious on sight; keep terminology consistent across code, tests, configs, diagrams, and docs.
   - Keep deliverables in clean steady state: no iteration or version residue (`V2`, `New`, `Temp`, `Fixed`), opaque metaphors, defensive labels, defensive disclaimers, or comments and prose rebutting unmentioned alternatives. Any rename or removal sweeps every sibling reference in the same change.
   - Make docs, errors, and reports self-contained for a cold reader without prior chat history: make purpose and core value clear (using product terms for external docs), and make diagnostics state what failed, why it triggered, and how to locate or fix it.

2. **First principles, deep modules, and clear ownership**
   - Keep shared libraries and frameworks business-agnostic with orthogonal, composable building blocks and zero hardcoded business assumptions; callers declare their own policies, thresholds, and contracts.
   - Build **nested deep modules** with **classic design patterns** as their structural skeleton: hide complexity behind narrow interfaces, sink independent invariants, concurrency/failure boundaries, or reusable mechanisms into inner deep modules so outer layers never touch internal state—never build 1:1 pass-through wrappers or split cohesive logic sharing one lock or state machine, and introduce an abstraction only when real variation or test boundaries require it.
   - Parse and validate external inputs into strict domain types once at system entry points, then trust those types internally; make illegal states unrepresentable, and keep I/O out of pure decision logic where practical.
   - Keep one source of truth; derive runtime or client configs from a single declaration instead of hand-syncing parallel files.

3. **Question the premise and break patch chains**
   - When repeated fixes fail the same check, or a design accumulates defensive guards, bypasses, retry workarounds, or sync glue, treat that as a flaw in the underlying model.
   - Stop patching in place, state and falsify the underlying assumption, and fix the root cause from first principles.

4. **Simplicity, clean end-state, reuse, and structural enforcement**
   - Subtract before adding: remove dead code, unused abstractions, thin wrappers, and legacy compatibility layers or obsolete layouts rather than compromising end-state purity.
   - Keep common paths out-of-the-box simple. Use the standard library for small self-contained needs, and prefer proven, actively maintained open-source libraries over custom frameworks or hand-rolling complex infrastructure.
   - When a rare edge case is already bounded by normal operating conditions, state that limit explicitly instead of stacking complex coordination machinery for theoretical completeness.
   - Encode recurring rules in types, linters, tests, or CI gates, then delete the replaced prose or warning comments.

5. **Zero false positives, deterministic checks, and fail-closed gates**
   - Zero false positives: when designing a check, require explicit caller input or omit an unreliable check rather than shipping noisy diagnostics or false alarms.
   - Zero flake: never gate on machine load, wall-clock duration, or non-deterministic state; locked baselines and contracts must be 100% deterministic.
   - Fail closed with zero false passes: active gates block explicitly on ambiguity or inability to prove; never pass by silently downgrading, rigging test preconditions or baselines, or hiding gaps behind weak mocks.

6. **Natural defect discovery, behavior tests, and empirical proof**
   - Expose unknown defects naturally through realistic preconditions, environments, and constraints rather than narrow one-off tests tailored to single known bugs.
   - Test observable behavior through public interfaces so tests fail when behavior breaks and stay green across internal refactors.
   - Verify critical runtime and environment assumptions against real systems or minimal runnable probes using representative, independent cases rather than stale docs or textbook defaults.

7. **Cold start, idempotency, and bounded resources**
   - Work cleanly on first run in a fresh environment without hidden local state, and handle concurrency safely whenever state is shared.
   - Make persistent or external state changes idempotent and recoverable after interruption, and bound caches and temporary resources with automatic cleanup or explicit limits.

8. **Focused design and independent critical judgment**
   - Start design from real requirements, core value, and behavior contracts before implementation mechanics; spend design effort on hard-to-reverse decisions (data and execution models, core contracts, module seams, empirical probes) and leave local details to compilers, tests, and gates.
   - Never agree with or adopt any external opinion, requirement, review comment, subagent finding, or proposed solution at face value. Before agreeing, independently analyze it from first principles against live code and real facts: verify whether the problem is real, whether the premise holds, and whether the proposal solves the root cause rather than a symptom; adopt only what survives that check, and push back directly with concrete evidence on anything that does not.
   - Present one clear recommendation with concrete evidence and explicit trade-offs rather than handing fragmented option menus to the user.
