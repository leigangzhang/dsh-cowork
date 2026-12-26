# UI review and acceptance

Status: current

This page owns a UI change's impact scope, minimum checks, evidence grades, finding format and verdict. Rule owners are [styling.md](../../client-ui-write/references/styling.md), [components.md](../../client-ui-write/references/components.md) and [geometry.md](../../client-ui-write/references/geometry.md); judgment cases are in [review-cases.md](./review-cases.md).

## Authority order

When sources conflict, take facts in this order:

1. `src/client/**` is the current rendered fact and defines as-is.
2. The current feature design record (when it exists) owns that feature's design intent; a frozen plan or design archive is history.
3. The reusable UI rules in `client-ui-write`'s references own the constraints; this page and its cases own the review method.
4. A plan document owns scope and milestones only, never current appearance.
5. Archived execution records and source research are for traceability only and are not acceptance evidence for the current state.

When a document and the code disagree, the code is as-is; record the difference in the feature design record or the gap list. Do not revert the UI to an old plan.

## Choose the check scope by impact

| Change | Minimum check |
|---|---|
| Local copy, icon, colour or spacing | the screen or overlay around it, its adjacent groups, and distant peers that share an axis or role |
| Page, form, card layout or a new overlay | the whole page or overlay, including content after scrolling and expansion |
| Shared control or global style | every affected consumer, in its different layouts, content and state variants inside the real assembled context |
| Behaviour change with no visual change | loading, error, disabled, expanded, focus and overlap states that can change a visible relationship |
| Explicit full review | every region and relevant state in the agreed scope; the coverage record marks inspected, defect or uninspected item by item |

An ordinary local change does not need a separate plan, a full-page screenshot, or a coverage table; it still must inspect the actual page and its direct impact.

## Minimum checks

- **Colour or opacity**: both light and dark themes, including affected text/background and status combinations.
- **Layout, spacing, typography or size**: a constrained container, long content and wrapping; inspect both sides of a breakpoint, alignment, cropping and main-action reachability.
- **Interaction**: the changed path plus affected focus, disabled, loading, error, expanded, overlap and closed states.
- **Shared control or global style**: trace the consumers and inspect the different assembled layouts and states; one isolated sample does not prove coverage.

390 CSS px is the primary minimum viewport. Unexpected overlap, cropping, page-level horizontal scroll, or an unreachable main action fails the review. When touch behaviour matters, check hover, tooltip, keyboard and input capability per [responsive-ui](../../responsive-ui/SKILL.md).

## Evidence grades

| Evidence | Proves | Does not prove |
|---|---|---|
| Automated metadata: `npm run check:repo-rules`, the style guard, documentation checks | rules and links are valid | that the interface works |
| Behaviour: `npm test`, `npm run test:unit`, `npm run test:browser` | state and interaction logic | visible relationships |
| Human visual: runtime screenshots and the coverage record | whole-page relationships, themes, constrained widths | that the logic is correct |

The three grades do not substitute for each other. A rendered change under `src/client/**` needs a real `npm run test:browser` result; green tests are not a visual pass, and a good-looking screenshot is not proof of correct interaction.

## Collecting evidence

- Evidence comes from the actually running page, not from design renders, component fixtures, or memory.
- before/after is needed only when a comparison is requested, a broad regression is being assessed, or a full review is underway. Capture the before state before editing, including the then-uncommitted changes; never reconstruct it afterwards and pass it off as the original baseline.
- Match content, theme, locale, viewport, zoom, DPR, interaction state and content anchor when comparing; let fonts, data and animation settle first.
- Screenshots and scene records go by default to `.dsh-cowork/ui-review/` or another explicit local directory and are not committed into the design system. Process evidence that must be kept long-term is a separate historical decision, not a current rule.
- When a scene is missing, state what is missing, why, and how it would be closed; do not replace that with "no screenshot, but it looks fine".

## Full review

Use a coverage table only when a full review is explicitly requested, several regions must be coordinated, or regression risk is high. Recommended columns:

| Column | Content |
|---|---|
| Screen or overlay and entry | the actual entry and the region under review |
| Semantic groups and cross-group relationships | intra-group spacing, inter-group spacing, shared axes, complete icon boxes |
| Conditions inspected | theme, width, long content, state, zoom |
| Defects and owner | finding id and responsible party |
| Evidence after the fix | screenshot, command and result |
| Not inspected | state explicitly; never "mostly covered" |

A full review may select a matrix by viewport, theme and state, but risk decides the matrix; it is not a fixed template for every change. The fixed 1280/1024/768/390 × light/dark × DPR2 capture is used only when complete coverage must be proven.

## Review order

1. Alignment: text starts, icon centres, control edges, repeated action columns.
2. Spatial grouping: inner versus inter-group gaps, hierarchy and reading order.
3. Density: whether the available space serves the task content.
4. Hierarchy: whether the next reading or decision step is visible.
5. States: whether selected, hover, focus, disabled and expanded stay distinguishable when they occur together.
6. Component choice: whether the interaction semantics match a tablist, menu, pill, read-only marker and so on.
7. Icon optics: complete icon box, foreground colour, visual centre and size.
8. Geometry: radii, curves, nested contours, materials and state fills.

Do not jump to geometry details while an earlier grade does not hold.

## Findings and verdicts

Every finding must be locatable, reproducible and fixable:

```text
<path>:<line> or <screenshot name>@<coords> · <observable relationship> · <reproduction> · required: <action>
```

- State the observable relationship, such as "the gap from the title to the action is smaller than the gap inside the action group, so the title sticks to it", not "the spacing looks wrong".
- State the reproduction condition: theme, viewport, state, data or scroll position.
- A verdict has exactly three values: inspected-clean, defect, uninspected; never merge them into "basically fine".
- The implementer cannot give the final verdict on their own output; a review that cannot execute verification may only declare itself a static review.
- Failing items: a missing `test:browser`, a missing required state, a design render passed as as-is, a fabricated before image, a relaxed guard, or a deleted assertion traded for green.

## Verification

- Documentation or rule change: `npm run check:repo-rules`.
- Visible UI change: complete the runtime checks for the impact scope and run `npm run test:browser` or the equivalent browser lane that the change hits.
- Change to the guard, a skill, or `tools/workflow.json`: also run `npm run check:rules-self-test`.
- The report states the commands actually run, their results, what did not run, and conclusions that cannot be falsified.
