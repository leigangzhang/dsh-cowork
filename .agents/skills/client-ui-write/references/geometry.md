# Geometry and radii

Status: current

This page owns the radius scale, nested contours, the full-round exception and the material rule for elevated surfaces. Tokens and the style guard belong to [styling.md](./styling.md); runtime-state review belongs to [review.md](../../client-ui-review/references/review.md).

## Choose the role before the size

Outer height H is in CSS pixels; R is the `border-radius` before the browser compresses overlapping radii. Width, label length, an occasional wrap, or content expansion never promote a control to a larger radius step on their own.

| Role | Typical size or example | Radius |
|---|---|---|
| Small detail | H < 20; keycap, inline code, micro control | R4 |
| Compact control | H 20–28; small button, compact icon button, compact menu item | R8 |
| Standard control or single-line unit | H 32–40; button, input, select, navigation row | R12 |
| Large control or grouped content | large button, deliberately multi-line unit, nested form group | R16 |
| Standalone content card | settings card, message bubble, onboarding entry card | R20 |
| Main container or floating panel | dialog, main panel, floating panel | R28 |

The available project radius roles are `--cwk-radius-xs/sm/md/lg/xl/panel`. Do not add a local step such as 10px, 14px, 18px or 24px for one component; derive real inset geometry with `calc()`.

## Nesting relationships

| Relationship | Rule | Common error |
|---|---|---|
| Concentric inset | inner radius is roughly the outer radius minus the inset, never below 0; both arcs share a centre | equal inner and outer radii make the band narrower or wider |
| Flush fill | the outer frame owns the visible radius; the inner region stays square on the joining edge or follows the clipping | every child gets its own radius, leaving notches |
| Independent sub-card | pick the step by the sub-card's own role, not by mechanically subtracting the parent padding | flatten every sub-card to the parent radius |
| Edge-aligned | a shared edge may be R0; round only the exposed outer corners | round all four corners of a flush edge |

Nested and hover fills must follow the same contour; `overflow: hidden` must not clip a menu, focus ring, or tooltip. Overlays that must escape clipping use a portal or an equivalent mechanism.

## Overlays and scrolling

Menus, popovers, and tooltips must fit the viewport with an edge margin, escape ancestor clipping, containing blocks, and neighbour coverage, and use a portal to body when needed. Flip only into a side that fits; never oscillate when neither side fits. Keep shared scrollbars inset inside rounded containers so the container or its edges do not clip them.

## Full round and pills

- Avatars, status dots and deliberately pill-shaped elements may use `50%` or `999px`.
- Declare full round only for a deliberate design; an ordinary small button does not become a pill just because it is short.
- In renderers that support `corner-shape`, write `corner-shape: round` alongside a full-round declaration so a global contour smoothing does not reshape it.
- The current mechanical guard covers colour, non-token radii, font weight, hover/focus and animation first; nested contours and full-round pairings stay under review and move into the guard later.

## Borders and elevated surfaces

- Neutral plane borders and dividers use a 0.5px hairline; dashed affordance borders and status-colour borders may stay 1px.
- Elevated surfaces such as menus, overlays, dialogs and panels use the elevation material without a neutral border; the elevation shadow carries its own hairline.
- Do not stack a neutral border on an elevation surface, and do not give an ordinary settings card a shadow to distinguish a tab.
- The current shared menu `.cwk-menu` keeps a 0.5px neutral divider border on top of the runtime elevation material; this is a reviewed existing exception. New or modified elevated surfaces are still reviewed under the no-neutral-border rule, and the C7 guard will unify them when it lands.
- Status-colour borders may stay; fill, stroke and shadow stay geometrically stable across hover, pressed, selected, loading and disabled.

## Verification

- Compare roles, contours and materials in both themes, a narrow container, long content and the affected states, per [review.md](../../client-ui-review/references/review.md).
- A legal token proves only that a value is on the scale; it does not prove neighbouring roles agree. Judge the latter on the whole rendered page relationship.
- When adding or changing a full round, a nested contour, or an elevated surface, name what was not inspected and what would close it.
