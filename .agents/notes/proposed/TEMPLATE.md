# Proposal: <one-line title>

Status: proposed
Date: <yyyy-mm-dd, the day the topic was first proposed>
Class: feature | bug-fix | simplification | architecture | process | testing

## Problem

<The motivation, written so it stands without the solution. What breaks, for whom, and what it costs today. Facts and observations, not adjectives.>

## Proposal

<The intended change, in the future tense. Plans, migration steps, and open questions belong here while the work is unbuilt. Name the exact files, keys, interfaces, or commands it will add or change.>

## 涉及的不变量

<List every product invariant this proposal adds, changes, or depends on, by id from the [invariant catalog](../../../tests/acceptance/invariants.json), and say in one sentence why it is affected. Each id must already exist in the catalog; add a new invariant there in the same change. When no product promise is affected, write "none" and say why.>

## Alternatives considered

<Mandatory, and it may not be empty. One bold-led paragraph per real alternative and why it lost. Recorded, never invented: if an alternative was genuinely never on the table, say so and say why not.>

**<Alternative A>.** <Why it lost.>

**<Alternative B>.** <Why it lost.>

## Acceptance criteria

<What observable state means done. Every line must be translatable into an assertion, a command, or a snapshot — if you cannot picture the check, it is a wish, not a criterion. Give each line a stable id and name, in backticks, the check or surface that would go red for it, so "if I broke this now, which check fails?" is answered next to the claim. The two below trace to real surfaces in tools/workflow.json; replace them.>

- [A1] <a statement that pins behaviour> — `source`
- [A2] <a statement that pins the workflow evidence> — `tests`

## Risks

<What could go wrong, and what the change knowingly gives up. Include the condition under which this decision should be revisited.>

## Delivery stages

<Optional. When the change is too large to land at once, split it into ordered stages that are each independently shippable and testable. Delete this section for small changes.>

1. <stage> — <what it makes true>
2. <stage> — <what it makes true>
