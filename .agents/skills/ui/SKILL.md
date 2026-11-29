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
2. **Take facts in the authority order** ([design-baseline.md](../../../docs/design/ui-replication/design-baseline.md) §1): `src/client/**` → `docs/design/<feature>/` → [deepseek-harness-ui.md](../../../docs/deepseek-harness-ui.md) → [PLAN-V0.2.md](../../../docs/PLAN-V0.2.md). The last one is historical for UI: it owns scope, not current appearance. When a document and the code disagree, follow the code and record the gap in the baseline's §5 table instead of rewriting the document into a prediction.
3. **Pick the rule owner.** Colour and token use: [token-mapping.md](../../../docs/design/ui-replication/token-mapping.md). Control identity, variants and state sets: [components.md](../../../docs/design/ui-replication/components.md). Geometry numbers and the measurement board: [visual-acceptance.md](../../../docs/design/work-item/visual-acceptance.md). Guard mechanics: [style-guard.md](../../../docs/design/ui-replication/style-guard.md). Findings, evidence and red conditions: [review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md).
4. **Make the smallest change.** Reuse a listed primitive or add a row to the primitive table first; a visual difference becomes a `data-*` variant, not a second class. Write `var(--dsw-alias-*, <design value>)` when a host token exists, keep `--cw-*`/`--cwi-*` as thin aliases that name their host token, and keep font weight ≤ 500. Do not invent `--dsw-*` names and do not add a UI component library.
5. **Capture evidence while the change is fresh.** Before editing, keep the before screenshot for any visible change; after editing, capture the after with identical content, theme, locale, viewport, zoom, device scale factor and state. Screenshots come from the running plugin, never from a design render.
6. **Report in three buckets:** passed, defects, not checked. A defect names `path:line` or screenshot coordinates plus the required fix; "styles are aligned" is not a result.

## Verification

- `npm run check` for docs, skills, publication, links and the client style guard.
- `npm run check:self-test` when touching `tools/workflow.json`, the guard, or a skill.
- `npm run test:coverage`, `npm run typecheck`, `npm run build` for a `.ts`/`.tsx` change; add `npm run test:browser` when the panel actually renders, and `npm run test:coverage:layered -- --base <verified-base>` before delivery.
- Screenshots: light and dark at 1280×900 plus 768×900 narrow, parameters from [review-acceptance.md](../../../docs/design/ui-replication/review-acceptance.md) §3; the images must be tracked files, never `.dsh-cowork/` paths.
- Name every check that did not run and why. Green unit tests are not a visual verdict, and a good screenshot is not a correctness verdict.

## Anti-patterns

- Quoting PLAN-V0.2's UI paragraphs as current behaviour, then "fixing" code back to the old state.
- Passing a design-render PNG as an as-is or before screenshot.
- Adding a raw hex, `!important`, or a 600 weight because the result looked close enough.
- Widening a guard exception, deleting an assertion, or skipping a case to turn a gate green.
- Copying a second implementation of a primitive already in the table instead of extending it.
- Reporting "all tokens used, so the visual review passes" — token legality is not page-level correctness.
- Giving the final verdict on your own implementation.
