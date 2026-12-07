# UI review cases

Status: current

This page collects judgment cases that help a reviewer apply the rules in [review.md](./review.md) to concrete relationships. The cases are not a second rule set; the value owner is still [geometry.md](../../client-ui-write/references/geometry.md), the control owner [components.md](../../client-ui-write/references/components.md), and the style owner [styling.md](../../client-ui-write/references/styling.md).

## Case 1: whole-page relationships before local geometry

**Observation**: the gap from the title to the first action is smaller than the gap inside the action group, so the title looks stuck to it.

**Judgment**: this is a grouping problem, not "the radius is off by 1px". Adjust the space between the title and the action group first, then check the rhythm inside the group.

**Wrong fix**: only shrink the buttons or the title size to manufacture visual separation.

**Re-test**: the grouping relationship still holds with a long title, a narrow container, and hover and focus present together.

## Case 2: align complete boxes, not single pixels

**Observation**: an icon looks higher or left of the text, but both the icon centre and the text baseline sit on the design axis.

**Judgment**: compare the centres and starts of the complete icon box, text box and control box first, then decide whether optical compensation is needed. Painted pixels are not the layout box.

**Wrong fix**: move only the icon path, so other icon sizes fall out of line again.

**Re-test**: the shared axis still agrees across sizes, font weights and with or without a trailing icon.

## Case 3: inner spacing must be smaller than outer spacing

**Observation**: the distance from a card title to its description is almost the same as the distance from the description to the next card, so the list reads as ungrouped.

**Judgment**: intra-group relationships must be tighter than inter-group ones. Adjust the card's internal gap or the group spacing, not every gap globally.

**Wrong fix**: give every card a heavier shadow to hide the grouping mistake with material.

**Re-test**: a long description, wrapped content and an expanded state still keep the intra-group/inter-group hierarchy.

## Case 4: density serves the task content

**Observation**: to fit more rows, every gap, font size and icon is shrunk together and the body text becomes hard to read.

**Judgment**: decide first which content can collapse, wrap, or move to a secondary region; do not cut every size evenly.

**Wrong fix**: smaller type and lighter colour together, which only lowers readability further.

**Re-test**: at 390px, with long content and at 125%/150% zoom, nothing overlaps, crops, or makes the main action unreachable.

## Case 5: do not stack emphasis channels

**Observation**: one region expresses hierarchy with bold, an accent colour, a background block, a border and an icon at once, so the real primary/secondary relation is invisible.

**Judgment**: keep one primary emphasis channel per information unit; build hierarchy with space and type size, and use colour for meaning rather than decoration.

**Wrong fix**: add more bold or more colour to "make the important thing more obvious".

**Re-test**: the primary/secondary relation stays distinguishable with default, selected, hover, disabled and error states present together.

## Case 6: hover must not swallow selected

**Observation**: hovering a selected row shows a stronger hover background than the selected background, so the user thinks the selection moved.

**Judgment**: selected, hover and focus must be expressible at the same time; hover only adds feedback and does not override a persistent selection.

**Wrong fix**: delete hover, or make selected a lighter colour.

**Re-test**: check a hovered selected row, a focused selected row and a hovered neighbour side by side.

## Case 7: component semantics are not chosen by shape

**Observation**: a row of read-only statuses uses clickable pills, and the user clicks with no effect.

**Judgment**: use `Chip` for read-only status, selectable pills for multi-select filters, and a tablist for mutually exclusive views. Geometric similarity does not justify replacing semantics.

**Wrong fix**: add a fake pressed state to a read-only pill so it "looks consistent".

**Re-test**: the keyboard, touch and screen-reader paths all communicate what the control is and what it does.

## Case 8: icons share the text foreground

**Observation**: the magnifier in a search field is darker than the placeholder and reads as an independent action.

**Judgment**: an icon and its adjacent text share one foreground role; an icon button instead needs an independent accessible name and a click target.

**Wrong fix**: shrink the icon without correcting its colour role.

**Re-test**: the icon/text relationship is consistent across empty, typed, focused and disabled states, in both themes.

## Case 9: read nested contours together

**Observation**: the outer card is R20 and the inner field R12, but the visible gaps from the field's corners to the outer edge are unequal.

**Judgment**: classify the relationship as concentric inset, flush fill, or independent sub-card first, then check contour and inset under that relationship.

**Wrong fix**: set every inner element to the parent's radius.

**Re-test**: fill and stroke follow the same contour in default, hover, pressed, focus and expanded states.

## Case 10: a legal token is not a correct look

**Observation**: every colour, radius and font weight uses a legal token, yet page axes break, grouping is muddled and focus is invisible.

**Judgment**: a legal token proves membership only; whole-page relationships, states and reachability are reviewed separately.

**Wrong fix**: substitute a passing guard or green tests for a visual verdict.

**Re-test**: re-check the impact scope per [review.md](./review.md) and list the uninspected items explicitly.
