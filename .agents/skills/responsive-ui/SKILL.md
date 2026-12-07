---
name: responsive-ui
description: Use when designing, implementing, or reviewing responsive client layouts, mobile and touch behavior, text truncation, icon-only controls, tooltips, keyboard behavior, or focus during width changes.
---

# Responsive client UI

Use this skill with [client-ui-write](../client-ui-write/SKILL.md) for width, touch and constrained-layout decisions.

## When to use

Use when a change affects page or panel width, wrapping, truncation, touch behavior, responsive controls, keyboard access, tooltips, or focus after a layout change.

## How

1. **Start at 390 CSS px.** The primary acceptance minimum is 390px. There must be no unintended overlap, clipping, page-wide horizontal scrolling, or inaccessible primary actions. Below 390px, requirements may relax.
2. **Use the decision order.**
   - First adjust space allocation or wrap content onto another line.
   - Then consider truncation, icon-only controls, or moving secondary actions into a More menu.
   - Primary actions and primary states must remain present.
   - Do not hide conflicts through global clipping, shrinking all font sizes, or reducing click targets.
   - Reduce font size only when product design specifically requires it.
3. **Keep truncated content available.** Truncation must not lose errors or primary information, and the full value must be reachable on a secondary page, expanded state, or menu. Use single-line truncation for tabs, visible selectors, buttons and tags; let important untruncated information wrap.
4. **Prefer full titles.** Move the action area to another line when needed. If a title is line-clamped, keep the full title reachable.
5. **Reduce to an icon only when it is self-explanatory.** Icon-only actions need a tooltip and an accessible name. Do not reduce a navigation action to an icon merely to save space.
6. **Gate hover by capability.** CSS hover belongs under `@media (hover: hover)`. Touch actions remain visible or reachable through an explicit control; do not leave sticky hover backgrounds or hover-only buttons. Keep selected, expanded, pressed and focus states independent of hover.
7. **Preserve focus across width changes.** Do not remount a control solely to change layout. If a focused control disappears, move focus to a sensible remaining control without opening the mobile keyboard unnecessarily.
8. **Use tooltips by information value.** Do not show auxiliary-only hints such as action names or shortcuts on touch; informational tooltips must support tap-to-show.
9. **Do not raise the mobile keyboard automatically** unless the user action explicitly intends text entry.
10. **Use CSS capabilities for presentation.** Width queries select layout; `(pointer: coarse)` and `(hover: none)` describe input capability. Text fields use a 16px floor under `(pointer: coarse)` to avoid focus zoom; fine pointers keep compact sizes.

## Verification

- Inspect 390px, a constrained width just outside the change, and long/wrapping content in the assembled page or dialog.
- Check primary-action access, focus, selected/disabled/loading/error states, and both themes when colour or state treatment changes.
- For rendered `src/client/**` changes, run `npm run test:browser`; for source changes, run the owning type, build and coverage checks.
- Name any unavailable device or state instead of treating Chromium emulation as a real-device pass.

## Anti-patterns

- Hiding overflow globally or reducing every font and gap to make a narrow layout fit.
- Icon-only navigation, hover-only actions, or tooltips that are the only path to an action.
- Sticky hover styles on touch, or focus lost after a breakpoint change.
- Treating viewport width as proof that the primary pointer is coarse.
- Claiming mobile verification from a desktop-only screenshot set.
