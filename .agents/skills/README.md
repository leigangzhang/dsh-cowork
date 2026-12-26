# Skills

Each directory here is one trigger layer: a single `SKILL.md` an agent loads only when its own condition matches. This page is a way in — which one to reach for — and deliberately not a list of when each one loads, because that is each skill's `description`, the text the loader reads.

## Using one

An agent loads a skill by name once its `description` matches the work. Skills are loaded, not read in order, so the table below is a way in rather than a sequence. A skill carries only process, facts, and rules: `npm run check:repo-rules` proves the description opens with a load trigger and that a skill names no frozen plan path, while the procedure it documents determines its body. Skills are agent inputs, not reader-facing pages, so they stay in one language.

## Which one to reach for

| The question you have | Skill | What it gives you |
|---|---|---|
| How do I write, restructure, budget, or publish a document? | [`write-docs`](write-docs/SKILL.md) | kinds, placement, link/mirror/generate, budgets, and the publication switch |
| Which contracts must this prose keep, and where does each kind belong? | [`prose-standard`](prose-standard/SKILL.md) | complete-proposition editing, required coverage by location, and borderline decisions |
| This prose reads like a leaked authoring session | [`trim-cot-leakage`](trim-cot-leakage/SKILL.md) | what to cut, and which factual clauses have to survive the cut |
| I need to review a change or judge whether findings are fixed | [`code-review`](code-review/SKILL.md) | scope report, evidence selection (including the UI browser run and screenshot matrix), review priorities, and finding format |
| Which checks should I run before pushing? | [`pre-push-checks`](pre-push-checks/SKILL.md) | smallest owning evidence, lib sync, safe push, and verification |
| How do I choose a run mode, dispatch stages, or merge? | [`dispatcher-sessions`](dispatcher-sessions/SKILL.md) | Single session, dispatcher with execution sessions, and AgentTeam: shared rules, caps, approval boundary, baseline sync, merge authorization, and delivery |
| How do I write a PR description with real evidence? | [`pr-description`](pr-description/SKILL.md) | motivation, interface/behavior changes, test design, disclosures, entries, proof, and AI usage |
| What can we safely simplify or remove? | [`find-simplifications`](find-simplifications/SKILL.md) | producer/consumer evidence, maintenance cost, and capability-loss review |
| How do I change the Cowork panel UI? | [`client-ui-write`](client-ui-write/SKILL.md) | rule owners, token/component limits, state and authority rules, guard mechanics, and the evidence a UI change owes |
| How is a UI change judged, and what does it owe? | [`client-ui-review`](client-ui-review/SKILL.md) | impact scope, evidence grades, review order, finding shape, and the verdict |
| How do I handle responsive, touch, truncation or focus changes? | [`responsive-ui`](responsive-ui/SKILL.md) | 390px baseline, space allocation, truncation, icon-only controls, hover capabilities, tooltips and width-change focus |
| A check, lane, or gate failed without an explanation in the diff | [`failure-triage`](failure-triage/SKILL.md) | freeze the evidence, assign one of the eight failure classes, reproduce on the smallest topology, and choose fix, known issue, or postmortem |
| A coverage gap, surviving mutant, or mutation timeout must be closed | [`test-gaps`](test-gaps/SKILL.md) | the order test, delete, categorized exception, stop; the timeout recheck; and floors set from the final ledger |
| How do I keep a test reliable under concurrency and shared host resources? | [`test-reliability`](test-reliability/SKILL.md) | execution topology, atomic allocation, global-state restoration, timeout budgets, quiescent teardown, and flake-masking rejection |
| How do I keep, archive, or delete Agent Notes? | [`archive-agent-notes`](archive-agent-notes/SKILL.md) | supersession checks, future-value classification, deletion, and the frozen archive manifest workflow |

## Related

- Every home in this repository, and what each one owns: [docs/README.md](../../docs/README.md).
- The rules these skills apply: [docs/AGENTS.md](../../docs/AGENTS.md).
- The checks that keep the skill set honest: [tools/workflow.json](../../tools/workflow.json) and [tools/check-invariants.mjs](../../tools/check-invariants.mjs).
