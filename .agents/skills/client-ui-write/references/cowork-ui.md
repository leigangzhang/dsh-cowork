# Cowork product UI integration

Status: current

This page records dsh-cowork's current screens, code entry points, style homes, runtime theme binding and verification commands. Reusable UI rules live in the [client-ui-write](../SKILL.md) references and the review method in [client-ui-review](../../client-ui-review/SKILL.md); design intent comes from current rendered code and the feature's current design record when present, never from a frozen plan. This page states product integration facts, not design-system rules.

## Screens and entry points

| Screen | Entry |
|---|---|
| Panel shell and tab row | [src/client/panel.tsx](../../../../src/client/panel.tsx) |
| Topic page v2 (list, groups, cards, menu) | [src/client/list.tsx](../../../../src/client/list.tsx), [src/client/model.ts](../../../../src/client/model.ts) |
| Inbox (request cards and notices) | [src/client/inbox.tsx](../../../../src/client/inbox.tsx), [src/client/inbox-model.ts](../../../../src/client/inbox-model.ts) |
| Work-item list and viewer | [src/client/work-item/](../../../../src/client/work-item) |
| Project memory | tab exists, body is a placeholder |
| Activity | tab exists, body is a placeholder |

The browser-half registration surface (tab type, tab body, title, bottom-bar entry, annotation node, work-item View) is in [src/client/index.tsx](../../../../src/client/index.tsx).

## Style homes

Styles are CSS string constants, injected once per screen as `<style data-plugin-css>`; do not introduce a component library, Tailwind, or runtime CSS-in-JS.

| Module | Owns |
|---|---|
| [src/client/styles.ts](../../../../src/client/styles.ts) | panel shell, tabs, list, topic cards, inbox, request cards, menu positioning and focus rings |
| [src/client/ui/styles.ts](../../../../src/client/ui/styles.ts) | shared primitive styles plus the `--cwk-*` alias layer (`CWK_CSS`, inlined into the panel sheet and the work-item sheet) |
| [src/client/annotation-styles.ts](../../../../src/client/annotation-styles.ts) | collapsing and the hint row of the annotation delivery message |
| [src/client/work-item/styles.ts](../../../../src/client/work-item/styles.ts) | work-item list and viewer shell, paper, toolbar, menus |
| [src/client/work-item/reading-styles.ts](../../../../src/client/work-item/reading-styles.ts) | Markdown reading typography |
| [src/client/work-item/rail-styles.ts](../../../../src/client/work-item/rail-styles.ts) | annotation rail and geometry handles |
| [src/client/work-item/attachment-styles.ts](../../../../src/client/work-item/attachment-styles.ts) | attachment thumbnails and the preview overlay |

## Runtime theme binding

- [theme.ts](../../../../src/client/theme.ts) is the runtime token adapter: it maps project semantic roles to the runtime's public `--dsw-*` aliases and keeps light/dark fallbacks for a missing alias.
- Design colours or local colour values are fallbacks only, in `var(--token, <fallback>)`; new styles must not write a literal colour.
- `--cwk-*` is this repository's thin alias layer; roles are defined in `theme.ts`. Feature styles consume roles and do not copy runtime token names.
- The runtime resolves light and dark. Feature styles must not write theme selectors or maintain a second dark override block.
- Dark mode applies through `body[data-ds-dark-theme]`; [theme.ts](../../../../src/client/theme.ts) switches fallbacks only under that attribute. Components do not decide the theme themselves.
- `CWK_CSS` is inlined into both the panel sheet and the work-item sheet, and the work-item sheet mounts later. A panel override of a shared class must use a two-class selector (for example `.cw-card-menu.cwk-menu`) rather than competing with the later sheet through a single class.
- Shared primitives, the component catalog and state rules follow [components.md](./components.md); colours, font weight and guard rules follow [styling.md](./styling.md); radii, nesting and materials follow [geometry.md](./geometry.md).

## Steps for a UI change

1. Load the [client-ui-write](../SKILL.md) skill; also load [responsive-ui](../../responsive-ui/SKILL.md) when the change affects width, touch, or truncation.
2. Locate the screen, code entry and style owner on this page; `src/client/**` is the current rendered fact.
3. Confirm intent from current code and, when present, the feature's current design record; never revert to a frozen plan. Read [geometry.md](./geometry.md) for geometry values and [components.md](./components.md) for control choice.
4. Choose the impact scope and evidence per [review.md](../../client-ui-review/references/review.md); an ordinary local change does not need a fixed screenshot matrix.
5. After the change, run the style guard, the browser check and the behaviour tests the change hits; separate inspected-clean, defect and uninspected in the report.

## Verification

- Style, documentation, rule or skill change: `npm run check:repo-rules`.
- Change to `.tsx`/`.ts` behaviour: `npm run test:unit`, `npm run check:typescript`, `npm run build`; add `npm run test:browser` for a rendering change.
- Change to `tools/workflow.json`, the guard, or a skill: also run `npm run check:rules-self-test`.
- Before delivery, select the final evidence set with `npm run dev:change-scope -- --base <verified-base>`; the evidence commands are owned by [tools/workflow.json](../../../../tools/workflow.json).
- Put runtime screenshots in `.dsh-cowork/ui-review/` or another local directory, not in the design system; long-lived process evidence is a separate historical decision, not a current rule.

## Related

- Reusable UI design system: [client-ui-write](../SKILL.md) and [client-ui-review](../../client-ui-review/SKILL.md)
- Historical design indexes are not current authority; confirm intent from current code and the feature's current design record when present.
- Test and evidence strategy: [docs/testing.md](../../../../docs/testing.md)
- UI skills: [client-ui-write](../SKILL.md) · [client-ui-review](../../client-ui-review/SKILL.md) · [responsive-ui](../../responsive-ui/SKILL.md)
