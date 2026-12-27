---
name: client-ui-write
description: Use before changing dsh-cowork client UI — adding or modifying a control, layout, style, state, or screen.
---

# Client UI implementation

This skill owns how to change the Cowork panel: locate the surface, take facts in authority order, reuse before adding, make the smallest change, and leave the evidence the change owes. [client-ui-review](../client-ui-review/SKILL.md) owns how the result is judged; [responsive-ui](../responsive-ui/SKILL.md) owns width, touch, and truncation.

## When to use

Use before changing anything under `src/client/` that changes visible output, before adding a control or visual state, and when deciding which UI rule owns a decision. Use [responsive-ui](../responsive-ui/SKILL.md) when the change touches width, touch, truncation, tooltips, or focus during a width change.

## How

1. **Locate the surface.** Current screens, code entry points, style homes, runtime theme binding, and verification commands live in [cowork-ui.md](./references/cowork-ui.md). Read a feature's design intent from the current rendered code and the feature's current design record when one exists; a historical plan is never the current appearance source.
2. **Take facts in authority order.** The order and its conflict rule are owned by [review.md](../client-ui-review/references/review.md#authority-order): rendered source is as-is, the feature design record owns intent, this skill's references own reusable rules, and plans or archived history never define current appearance.
3. **Reuse before adding.** Check the shared catalog in [components.md](./references/components.md) and its real usage in the assembled page. Extend an existing control with a variant or `data-*` state; do not create a second implementation of an existing role. Controls shared by several surfaces live in `src/client/ui/`.
4. **Pick the rule owner.** Colour, tokens, and materials: [styling.md](./references/styling.md). Control catalog, states, and selection: [components.md](./references/components.md). Radii, nesting, and elevation: [geometry.md](./references/geometry.md). Responsive behaviour: [responsive-ui](../responsive-ui/SKILL.md).
5. **Make the smallest change.** Keep the existing class, `data-*`, `data-testid`, and ARIA contracts unless the change explicitly requires a contract update. Express visual differences through variants, not copied selectors.
6. **Inspect the affected states.** Default, hover, focus-visible, selected, disabled, loading, error, expanded, and overlap; both themes for a colour change; a constrained width and long content for layout; every consumer for a shared control. The impact scope that sets the minimum is owned by [review.md](../client-ui-review/references/review.md#choose-the-check-scope-by-impact).
7. **State what you inspected.** Classify the result as inspected-clean, defect, or uninspected; name missing checks and the verification that would close them. The verdict itself belongs to a reviewer, not the implementer.

Use [alignment.md](./references/alignment.md), [spacing.md](./references/spacing.md), and [icons.md](./references/icons.md) only when the task needs those judgments.

## Verification

- `npm run check:repo-rules` for styles, links, skills, and the client style guard.
- `npm run check:rules-self-test` when touching a skill, `tools/workflow.json`, or the style guard.
- `npm run test:browser` whenever `src/client/**` renders differently; a green unit test is not a visual result.
- `npm run test:unit`, `npm run check:typescript`, and `npm run build` for `.ts`/`.tsx` changes; `npm run dev:change-scope -- --base <verified-base>` selects the final evidence set.
- Report every command actually run, its exit code, and every relevant check that did not run.

## Anti-patterns

- Treating a plan or an archived record as the current appearance source.
- Adding raw colour, a literal radius, `!important`, or a second copy of an existing control because it looks close enough.
- Reporting "tokens are legal" or "tests are green" as a visual result.
- Adding a shared primitive without registering its responsibility and state set in [components.md](./references/components.md).
- Hiding an uninspected state behind "looks fine overall".
