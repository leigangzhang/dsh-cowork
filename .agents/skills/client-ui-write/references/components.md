# Shared components

Status: current

This page owns the catalog, responsibilities, state sets and selection rules for shared UI primitives. Style values belong to [styling.md](./styling.md), geometry values to [geometry.md](./geometry.md), and the review method to [review.md](../../client-ui-review/references/review.md).

## Reuse order

1. Find an existing shared primitive first, and check its real usage in the assembled page.
2. When an existing primitive can express it, use an existing variant or `data-*` state; do not copy a new control.
3. Add a primitive only when the responsibility, the keyboard path or the state set genuinely differs; register its responsibility and state set on this page before adding it.
4. A primitive holds no product state, reads no business data and builds no business copy; the caller passes the data, actions and complete labels.

## Catalog

| Primitive | Responsibility | State set | Key constraint |
|---|---|---|---|
| `Button` | Trigger an action, submit, or navigate | default / hover / active / focus-visible / disabled | Primary and secondary actions share one geometry; an icon button always has an accessible name |
| `IconButton` | An action entry shown only as an icon | same as above | The icon explains itself; a hover tooltip does not replace the accessible name |
| `Card` | A list item, grouped content, or clickable container | default / hover / selected / disabled | A card may use `article`, `div` or button semantics, chosen by content |
| `Chip` | A read-only status marker | colour by tone, no interactive state | Do not pass it off as a selectable filter or tab |
| `Menu` / `MenuItem` | Floating actions, sorting, or grouped operations | closed / open / item hover / focus-visible | Esc closes and returns focus; outside click closes; arrow keys reach items |
| `Skeleton` | Loading placeholder | loading | Do not fake real content; keep an understandable loading semantic |
| `EmptyState` | Empty, error, or read-only notice | empty / error / neutral | An error must offer retry or a clear next step |
| `Field` / `Input` | A labelled single-line input | default / focus-visible / invalid / disabled | Label, error and help text belong to the caller |
| `Tooltip` | Supplementary explanation or action name | hidden / visible | Carries auxiliary information only; never the sole action entry |

This table is the only catalog of the shared layer. Update it when adding or removing a primitive; an unregistered shared control is a review finding.

## Selection rules

| Interaction | Use | Do not use |
|---|---|---|
| Switch between mutually exclusive views | tablist with `aria-selected` | a group of `Chip`s or plain buttons |
| Multi-select, independent filters | selectable pills or checkboxes | tablist |
| Read-only status | `Chip` | selectable pill, button |
| Several actions or groups | `Menu` / `MenuItem` | a tooltip that carries actions |
| Explain one action or field | `Tooltip` | a menu |
| Primary and secondary actions | an explicit `Button` variant | a clickable `Card` posing as a button |

Geometric similarity is not a selection reason. Decide semantics, keyboard path and state set first, then the control's shape.

## Feedback surfaces

Choose feedback by message lifetime. Transient success or failure uses an app-level notice that survives the panel or tab that reported it: a deletion may close its source panel, so a notice owned by that panel disappears with it. Do not report pending states as notices. A failed operation keeps its visible data, and a failed deletion keeps its row. Query failures use an in-place notice with retry; field failures use inline validation. Keep a compact notice beside populated content; center a full error state only when the panel is empty. Prefer short plain-language messages, and omit the trailing full stop in Chinese notices of at most two sentences. Reserve space or overlay the notice so neighbours do not shift.

## Loading states

Lists use skeletons; other page-level loads use one centered bare spinner. Keep one loading treatment per page or component, including concurrent regions. Add loading text only when the surrounding context requires it.

## States and reachability

- Every interactive primitive defines complete rules for default, hover, active, focus-visible and disabled; state a reason for any state it does not need.
- Every action must be completable with the keyboard alone; the control owner owns Esc, arrow keys, Home/End and focus return for menus.
- A tablist switches both `aria-selected` and the visible selected state; a disabled item keeps a reachable explanation but triggers no action.
- Touch does not depend on hover; an action stays visible without hover or is reached through an explicit entry.

## Verification

- `npm run check:repo-rules` covers the executable parts: style guard, documentation links and primitive structure.
- A shared primitive change is checked against every affected consumer per [review.md](../../client-ui-review/references/review.md) and runs `npm run test:browser`.
- A new interactive primitive gets a behaviour test; do not assert CSS declarations only.
- Feedback and loading states are judged in populated and empty panels, including concurrent regions and notices whose source panel can close.
