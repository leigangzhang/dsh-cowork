# Icons and icon actions reference

Use this reference when selecting, placing, sizing or reviewing icons and icon-only actions.

## Reuse and meaning

1. **Reuse an existing icon for the same meaning.** Do not add a second glyph for an action that already has an established symbol.
2. **Use a familiar icon for an icon-only action.** If the meaning is ambiguous, keep a text label or move the action into a menu.
3. **Give every icon-only control an accessible name.** A visual tooltip is not a substitute for `aria-label` or visible text.
4. **Do not use an icon for navigation when the destination is not obvious.** A More menu or labelled link is safer.

## Geometry

- Compare complete icon boxes, not individual painted marks. The box includes intentional internal whitespace.
- Use the shared icon size scale; do not compensate for one icon by changing its neighbour.
- Keep the icon centre on the control's intended axis. A hit target may be larger than the icon box.
- Keep line weights consistent within one role; different roles may carry different visual weight.
- Icons and adjacent text that form one message share the same foreground role. An icon-only action has its own control role.

## States and feedback

- Hover, focus, pressed, disabled and selected states must remain distinguishable without relying on the icon alone.
- Tooltips are supplemental. A touch user must still reach the action and understand it without hover.
- Loading and disabled icons keep their geometry stable; use opacity, a spinner or an explicit state, not a size jump.
- Decorative icons are hidden from assistive technology; informative icons need a name or adjacent text.

## Verification

Inspect the icon at its real display size, beside its label and neighbours, in light/dark and relevant states. Check the complete icon box, foreground colour, focus ring and hit target. Confirm the action remains reachable by keyboard and touch.
