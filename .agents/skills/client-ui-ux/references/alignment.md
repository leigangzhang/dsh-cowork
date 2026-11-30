# Alignment reference

Use this reference when comparing shared axes, text starts, icon boxes or group positions.

## Rules

1. **Choose the reference before nudging.** Identify the page or group container, the shared axis, and the peer set. A local alignment fix must not break the same reference elsewhere.
2. **Compare text starts, not glyph pixels.** Use line-box starts and readable edges. Unequal glyph shapes do not justify different text origins.
3. **Compare complete icon boxes.** An icon box includes intentional internal whitespace. Do not align every painted mark independently.
4. **Keep peer roles on one axis.** Same-role, same-size controls share a text start or center. A different role may intentionally use a different origin; record the reason.
5. **Treat compound controls as one object.** A trigger and its menu text start must agree across icon sizes and content lengths. Header actions and row actions are independent groups and need not share an axis.
6. **Center by the visible group, not by one child.** When a content group is centered, compare the complete group boundary, including leading/trailing icons and affordances.
7. **Tree indentation is structural.** Indentation communicates depth; do not compensate with arbitrary icon or text offsets.
8. **Hit targets are not icon boxes.** A control may have a larger click target while its icon and label remain on the shared axis.

## Verification

Inspect the page or dialog at normal content, long content and constrained width. Compare text starts, icon centers and control edges in the assembled layout; include hover and focus only when they change the visible outline.
