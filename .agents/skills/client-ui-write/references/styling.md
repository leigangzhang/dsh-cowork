# Styles and tokens

Status: current

This page owns UI style ownership, semantic token usage and the executable style guard. It does not list runtime tokens; the runtime binding belongs to [theme.ts](../../../../src/client/theme.ts), and current screen entry points belong to [cowork-ui.md](./cowork-ui.md).

## Ownership

| Layer | Owns | Does not own |
|---|---|---|
| `src/client/theme.ts` | runtime token binding, project semantic aliases `--cwk-*`, light/dark fallbacks | product screen structure, individual control styles |
| `src/client/ui/styles.ts` | shared primitive surfaces, menu and focus styles | page layout, product state, business copy |
| Feature style modules | that screen's layout, spacing, density and local variants | a second global theme, copies of shared controls |

Styles are injected as string constants in `<style data-plugin-css>`; do not introduce a component library, Tailwind, or runtime CSS-in-JS. Shared controls are registered only in the catalog in [components.md](./components.md); express a new visual difference as a variant or `data-*` state of an existing control first.

## Tokens

- Feature styles consume semantic roles only: no literal palette values, and no shared or runtime token names.
- Colour, border, surface and status colours resolve through project aliases; a literal value is allowed only as a `var()` fallback, keeping the surface readable when the runtime lacks the alias.
- Prefer existing typography roles for font size, line height and family; do not invent a size for one element.
- Radii come only from the role scale in [geometry.md](./geometry.md); full round is reserved for deliberately circular or pill shapes.
- The theme owner resolves light and dark. Feature styles must not write theme selectors or duplicate a parallel dark palette.

## Mechanically checked rules

`npm run check:repo-rules` runs [check-ui-style.mjs](../../../../tools/check-ui-style.mjs), reads style strings under `src/client/**`, and rejects:

- raw hex, `rgb()`, `hsl()`, `white`, or `black` in a value position;
- a `border-radius` literal that is not a token;
- `font-weight` above 500;
- `!important`;
- a token defined in the runtime namespace;
- `:hover` without a focus counterpart;
- animation without a `prefers-reduced-motion` fallback;
- a focusable component in `src/client/ui` without a focus-ring hook.

Existing violations are frozen in [ui-style-baseline.json](../../../../tools/ui-style-baseline.json). The baseline is a ratchet: a new violation fails on its own line; fixing one lowers the count in the same commit; deleting or renaming a selector updates the baseline. Never trade green for wildcard entries, relaxed rules, or deleted assertions.

Structural rules stay under review: [geometry.md](./geometry.md) owns nested contours and elevated surfaces, [review.md](../../client-ui-review/references/review.md) owns runtime-state relationships and evidence.

## Interaction states

- Fixed state set: default, hover, active, focus-visible, disabled; hover only enhances and never carries reachability.
- Write `:hover` inside `@media (hover: hover)`; touch must have a visible or explicitly triggerable action entry. Existing hover rules are not all wrapped in the media query yet and stay frozen by the guard baseline and review; new or modified hover must use the media query and must not extend the existing pattern.
- `:focus-visible` uses an outline of at least 2px at passing contrast, with offset not below 0; never trade `outline: none` for a clean look.
- Return focus to the trigger after a menu closes; disable with `aria-disabled` plus an untriggerable control, not just a greyed look.
- Animation needs a reduced-motion fallback and must not block input, focus, or the close action.

## Verification

- Style change: `npm run check:repo-rules`.
- Change to visible output under `src/client/**`: choose the runtime-state checks by [review.md](../../client-ui-review/references/review.md) and run `npm run test:browser`.
- Change to the guard, a skill, or `tools/workflow.json`: also run `npm run check:rules-self-test`.
