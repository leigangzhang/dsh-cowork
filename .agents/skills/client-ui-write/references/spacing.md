# Spacing and grouping reference

Use this reference when a page or component feels cramped, loose, or visually ungrouped.

## Rules

1. **Name the semantic group first.** A label and its value belong together; two peer cards form a group; a section and its heading form a hierarchy.
2. **Inner gap is smaller than outer gap.** Content inside a group should be closer than that group is to its neighbour. If the relation reverses, fix the group space before changing component geometry.
3. **Use repeated rhythm intentionally.** Repeated rows share a stable internal gap. Different levels may use different rhythm; do not average every gap to one value.
4. **Separate by space before decoration.** Prefer spacing, alignment and hierarchy over adding another border, shadow or background block.
5. **Preserve reading order when wrapping.** When a group wraps, keep its label attached to its content and keep the next group clearly separated.
6. **Do not compensate for bad density with more gaps.** First decide whether content should collapse, wrap or move to a secondary region.
7. **Keep spacing stable across states.** Hover, selected, focus, expanded and loading states may change fill or outline, but should not make neighbouring content jump unless the state intentionally changes layout.

## Verification

Inspect the assembled page or dialog with short, long and wrapped content at a constrained width. Compare gaps inside a group, between groups, and around the section boundary; check expanded and error states when they add content.
