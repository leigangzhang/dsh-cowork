---
name: client-ui-ux
description: Use before changing dsh-cowork client UI, reviewing a visual change, or deciding which UI rule owns a decision.
---

# Client UI design and review

Use this skill as the entry point for UI design, implementation and review. It owns the workflow and rule routing; detailed rules remain in their owning documents.

## When to use

Use before editing anything under `src/client/` that changes visible output, before adding a control or visual state, when selecting the owning rule, and when reviewing a UI change. Use [responsive-ui](../responsive-ui/SKILL.md) for width, touch, truncation, tooltips and focus changes.

## How

1. **Locate the surface.** Find the current product entry, its style owners and available checks in [cowork-ui.md](../../../docs/cowork-ui.md). Feature intent lives in `docs/design/<feature>/`.
2. **Take facts in order.** Current rendered source is as-is; feature design records own intent; [review.md](../../../docs/ui/review.md) owns the authority order and acceptance method. Plans and archived history never define current appearance.
3. **Choose scope by impact.** Inspect the actual page or dialog with directly affected neighbors; for shared controls or global styles, trace every affected consumer and assembled variant. Use the scope table in [review.md](../../../docs/ui/review.md).
4. **Pick the rule owner.**
   - Colour, token, material and style guard: [styling.md](../../../docs/ui/styling.md)
   - Control catalog, variants, states and component choice: [components.md](../../../docs/ui/components.md)
   - Radius, nested contours and elevation: [geometry.md](../../../docs/ui/geometry.md)
   - Review scope, evidence and findings: [review.md](../../../docs/ui/review.md)
   - Judgment examples: [review-cases.md](../../../docs/ui/review-cases.md)
   - Responsive behavior: [responsive-ui](../responsive-ui/SKILL.md)
5. **Reuse before adding.** Check the shared catalog and the assembled consumers first. Extend an existing control with a variant or `data-*` state; do not create a second implementation of an existing role. Controls shared by multiple surfaces live in `src/client/ui/`.
6. **Make the smallest change.** Keep the existing class, `data-*`, `data-testid` and ARIA contracts unless the change explicitly requires a contract update. Visual differences go through variants, not copied selectors.
7. **Inspect the rendered result.** Check the states the change can affect: default, hover, focus-visible, selected, disabled, loading, error, expanded and overlap. Colour changes require both themes; layout changes require a constrained width and long content; shared controls require their consumers.
8. **Report by relationship.** Review in this order: alignment, spatial grouping, density, hierarchy, states, component choice, icon optics, geometry. Write findings as `<path>:<line>` or `<screenshot>@<coords>` · observable relationship · reproduction · required fix.
9. **State coverage honestly.** Classify results as inspected-clean, defect, or uninspected. Name missing checks and the verification that would close them.

Use [alignment](references/alignment.md), [spacing](references/spacing.md) and [icons](references/icons.md) only when the task needs those judgments.

## Verification

- `npm run check` for styles, links, skills and the client style guard.
- `npm run check:self-test` when touching a skill, `tools/workflow.json`, or the style guard.
- `npm run test:browser` whenever `src/client/**` renders differently; a green unit test is not a visual verdict.
- `npm run test:coverage`, `npm run typecheck` and `npm run build` for `.ts`/`.tsx` changes; use `npm run change-scope -- --base <verified-base>` to select the final evidence set.
- Report every command actually run, its exit code, and every relevant check that did not run.

## Anti-patterns

- Treating a plan or archived record as the current appearance source.
- Passing a design render as as-is evidence, or reconstructing a before image after editing.
- Requiring a fixed screenshot matrix for every local change, or accepting an uninspected region as covered.
- Adding raw colour, a literal radius, `!important`, or a second copy of an existing control because it looks close enough.
- Reporting “tokens are legal” or “tests are green” as a visual verdict.
- Giving the final verdict on your own implementation.
- Hiding an uninspected state behind “looks fine overall”.
