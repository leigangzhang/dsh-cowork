---
name: client-ui-review
description: Use when reviewing a dsh-cowork UI change or deciding whether a visual change passes.
---

# Client UI review

This skill owns how a UI change is judged: authority order, impact scope, minimum checks, evidence grades, review order, finding format, and verdict. [client-ui-write](../client-ui-write/SKILL.md) owns how the change is made; the rule owners (styling, components, geometry, alignment, spacing, icons) live in its references.

## When to use

Use when reviewing a rendered change under `src/client/`, deciding whether a UI change passes, or judging whether a finding is a defect or out of scope. Use [client-ui-write](../client-ui-write/SKILL.md) to make the change and [code-review](../code-review/SKILL.md) for the surrounding review procedure.

## How

1. **Take facts in authority order.** Rendered source is as-is; the feature design record owns its intent; the referenced UI rules own reusable constraints; plans and archived history never define current appearance. When a document and the code disagree, the code is as-is and the difference goes into the feature record or the gap list. Full order: [review.md](./references/review.md#authority-order).
2. **Choose scope by impact.** The minimum for a local copy change, a page or overlay, a shared control or global style, a behaviour-only change, and a full review is a table in [review.md](./references/review.md#choose-the-check-scope-by-impact). An ordinary local change needs the actual page and its direct impact, not a fixed screenshot matrix.
3. **Run the minimum checks.** Both themes for colour; constrained width, long content, and wrapping for layout; the affected interaction states; every consumer for a shared control. 390 CSS px is the primary minimum viewport; overlap, cropping, page-level horizontal scroll, or an unreachable main action fails the review.
4. **Grade the evidence.** Metadata (`npm run check:repo-rules`, the style guard) proves rules and links; behaviour (`npm test`, `npm run test:unit`, `npm run test:browser`) proves state and interaction logic; human visual inspection proves whole-page relationships and themes. The grades do not substitute for each other. A rendered `src/client/**` change owes a real `npm run test:browser` result.
5. **Review in relationship order.** Alignment, spatial grouping, density, hierarchy, states, component choice, icon optics, geometry. Do not jump to geometry while an earlier grade does not hold.
6. **Write findings that can be fixed.** Each finding names a relative `path:line` or screenshot coordinate, the observable relationship, the reproduction condition (theme, viewport, state, data, scroll), and the required fix. A verdict is exactly inspected-clean, defect, or uninspected.
7. **Keep the verdict independent.** The implementer does not give the final verdict. A review that cannot execute verification declares itself a static review. A missing `test:browser`, an uninspected required state, a design render passed as as-is, a fabricated before image, a relaxed guard, or a deleted assertion traded for green are all findings.

Judgment cases are in [review-cases.md](./references/review-cases.md); use them to turn a rule into a concrete relationship, not as a second rule set.

## Verification

- `npm run check:repo-rules` for a documentation or rule change; add `npm run check:rules-self-test` when touching a skill, a guard, or `tools/workflow.json`.
- `npm run test:browser` at the reviewed head for a rendered change, or confirm its recorded result; confirm the affected runtime states from the impact scope above.
- `npm run dev:change-scope -- --base <verified-base>` names the reviewed range; report the commands run, their exit codes, what did not run, and conclusions that cannot be falsified.

## Anti-patterns

- Passing a rendered `src/client/**` change on unit tests or a green `check` alone.
- Accepting "screenshots attached" or a design render as as-is evidence; reconstructing a before image after editing.
- Requiring a fixed screenshot matrix for every local change, or accepting an uninspected region as covered.
- Reporting "basically fine" instead of inspected-clean, defect, or uninspected.
- Giving the final verdict on a change you implemented, or presenting another agent's run as your own.
- Reporting style nits while missing a state, reachability, or consumer defect.
