---
name: ui
description: Use when changing the Cowork panel UI, replicating a DeepSeek Harness visual rule into dsh-cowork, or judging whether a UI change matches the token, component, guard, and acceptance plans
---

# Cowork UI changes

The UI has four surfaces (topic page v2, inbox, work item, project memory) with one code-first authority order. Read the source before the design prose: a design record describes intent, the code describes the pixels.

## When to use

Use before editing anything under `src/client/` that changes visible output, before adding a control or a colour, when deciding which rule owns a visual decision, and when reviewing or accepting a UI change. Not for tool behaviour, store logic or routing — those have their own homes.

## How

1. **Locate the surface.** Find its code entry in [docs/ui.md](../../../docs/ui.md); the per-surface entry, design record and screenshot provenance are in [design-baseline.md](../../../docs/design/ui-replication/design-baseline.md) §2.
2. **Take facts in the authority order** ([design-baseline.md](../../../docs/design/ui-replication/design-baseline.md) §1): `src/client/**` → `docs/design/<feature>/` → [deepseek-harness-ui.md](../../../docs/deepseek-harness-ui.md) → [PLAN-V0.2.md](../../../docs/PLAN-V0.2.md). **PLAN-V0.2 is history for UI**: it owns scope, never current appearance, and is not an acceptance source — do not quote its UI paragraphs as "how it should look", and do not fix code back to them. When a document and the code disagree, follow the code and record the gap in the baseline's §5 table instead of rewriting the document into a prediction.
3. **Pick the inspection scope by visual impact, not by file count.** Read the owning group, its neighbours, and the far-away peers that share the axis or role:

| Change | Minimum to inspect | Extra evidence |
|---|---|---|
| Local copy, icon, colour, or spacing inside one control | The page or dialog that hosts it: owning group, adjacent groups, shared-axis peers | Result plus gaps in one short report; no plan, no screenshot set |
| Layout of a page, form, card, or a new dialog | The whole page or dialog, including scrolled and expanded content | Scope statement; before/after screenshots when a relation changed |
| Shared component or primitive under `src/client/ui/**` | Every consumer, in its assembled context, for each layout/content/state variant | Named consumer list plus screenshots per variant |
| Global typography, token, or stylesheet rule | The affected component families and page layouts, family by family | Token and guard evidence plus per-family screenshots |
| Behaviour change with unchanged styling | The states that can change a visible relation: loading, error, disabled, expanded, focus | State-by-state screenshots |
| Explicit full review | Every agreed area and related state; classify each as checked-clean, defect, or not-checked | Coverage record (acceptance plan §6) |

4. **Pick the rule owner.** Colour and token use: [token-mapping.md](../../../docs/design/ui-replication/token-mapping.md). Control identity, variants and state sets: [components.md](../../../docs/design/ui-replication/components.md). Geometry numbers and the measurement board: [visual-acceptance.md](../../../docs/design/work-item/visual-acceptance.md). Guard mechanics: [style-guard.md](../../../docs/design/ui-replication/style-guard.md). Screenshot matrix, finding format and red conditions: [review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md).
5. **Make the smallest change.** Reuse a listed primitive or add a row to the primitive table first; a visual difference becomes a `data-*` variant, not a second class. Write `var(--dsw-alias-*, <design value>)` when a host token exists, keep `--cw-*`/`--cwi-*` as thin aliases that name their host token, and keep font weight ≤ 500. Do not invent `--dsw-*` names and do not add a UI component library.
6. **Capture evidence while the change is fresh.** Keep the before screenshot for any visible change, then the after with identical content, theme, locale, viewport, zoom, device scale factor and state. Cover the matrix in [review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md) §3: 1280/1024/768/390 × light/dark at DPR 2, with the ±2px box and ±1px baseline/icon/border tolerances and WCAG AA contrast. Screenshots come from the running plugin, never from a design render, and every image path is a tracked file.
7. **Review in priority order** ([review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md) §4): alignment → spacing groups → density → hierarchy → state → component choice → icon optics → geometry. Do not jump to geometry while a shared axis is broken.
8. **Write findings in one shape** (§5): `<path>:<line>` or `<screenshot>@<coords>` · the observable relation · the reproduction condition · `必改: <action>`. "Spacing looks off" and "all tokens are used" are neither findings nor pass reasons. Classify the outcome as checked-clean, defect, or not-checked; never collapse the three.
9. **Acceptance checklist** (§7 red conditions apply):
   - [ ] Surface located; facts taken in the authority order; no PLAN-V0.2 UI claim used as current behaviour.
   - [ ] Change confined to an existing primitive or a new documented row; token, weight and radius rules respected.
   - [ ] Screenshot matrix covered, or each missing cell named with its reason and follow-up.
   - [ ] `npm run test:browser` ran for a rendered change, with command, exit code and scenario count.
   - [ ] Contrast and 125%/150% zoom checked; 390px has no overlap, clipping, or unreachable primary action.
   - [ ] Findings carry position and required fix; the implementer did not give the final verdict.
   - [ ] Unrun checks named with their reason.

## Verification

- `npm run check` for docs, skills, publication, links and the client style guard; `npm run check:self-test` when touching `tools/workflow.json`, the guard, or a skill.
- `npm run test:coverage`, `npm run typecheck`, `npm run build` for a `.ts`/`.tsx` change; **`npm run test:browser` is required whenever `src/client/**` renders differently**, and `npm run test:coverage:layered -- --base <verified-base>` before delivery.
- Screenshots: the matrix in [review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md) §3, tracked paths only, never `.dsh-cowork/`.
- Name every check that did not run and why. Green unit tests are not a visual verdict, and a good screenshot is not a correctness verdict.

## Anti-patterns

- Quoting PLAN-V0.2's UI paragraphs as current behaviour, then "fixing" code back to the old state.
- Passing a design-render PNG as an as-is or before screenshot, or reviewing from memory instead of the running page.
- Shipping a `src/client/**` change with no `test:browser` result, or with screenshots that skip the matrix.
- Adding a raw hex, `!important`, a 600 weight, or a literal radius because the result looked close enough.
- Widening a guard exception, deleting an assertion, or skipping a case to turn a gate green.
- Copying a second implementation of a primitive already in the table instead of extending it.
- Reporting "all tokens used, so the visual review passes" — token legality is not page-level correctness.
- Reporting "looks fine overall" instead of checked-clean / defect / not-checked.
- Giving the final verdict on your own implementation.
