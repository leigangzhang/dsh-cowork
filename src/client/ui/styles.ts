/**
 * Shared component stylesheet for `src/client/ui/*`.
 *
 * Two rules decide what belongs here:
 *
 * 1. Colours and radii come from the `--cwk-*` layer ([theme.ts](../theme.ts)),
 *    which resolves every role through a host `--dsw-alias-*` token. The sheet
 *    carries no raw colour and no bare radius: the only literals are the
 *    fallbacks inside `var()`.
 * 2. A component keeps the legacy class its call site already rendered, so the
 *    visible class contract of the panel and the work-item viewer does not
 *    change; this sheet styles only what those sheets never owned (the popup
 *    menu surface and the tooltip anchor).
 *
 * The block is inlined into both existing sheets instead of mounted as a third
 * style tag: each surface must carry the alias layer whether or not the other
 * one is on screen, and a shared tag would need a mount owner neither surface
 * can prove.
 */
import { COWORK_ALIASES, COWORK_DARK_OVERRIDES, COWORK_THEME_CSS } from '../theme.ts'

/** `var(--cwk-<role>)`: the shared layer, addressed by role, never by value. */
function aliasVar(role: keyof typeof COWORK_ALIASES): string {
  return `var(--cwk-${role})`
}

/**
 * One role with its dark fallback spelled out, for a rule that needs the dark
 * value where the alias layer only exposes a light one (a shadow colour).
 */
function darkVar(role: keyof typeof COWORK_ALIASES): string {
  return `var(--dsw-${COWORK_ALIASES[role].token}, ${COWORK_DARK_OVERRIDES[role]})`
}

/**
 * Component rules. Each selector is a `cwk-*` class the components emit beside
 * their legacy class; nothing here re-styles a legacy class.
 */
const COMPONENT_CSS = `
.cwk-menu {
  position: absolute;
  z-index: 30;
  min-width: 132px;
  padding: 4px;
  border: 0.5px solid ${aliasVar('borderSoft')};
  border-radius: var(--cwk-radius-sm);
  background: ${aliasVar('surface')};
  color: ${aliasVar('ink')};
  box-shadow: 0 6px 16px color-mix(in srgb, ${aliasVar('ink')} 14%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cwk-menu-item {
  padding: 5px 8px;
  border: 0;
  border-radius: var(--cwk-radius-xs);
  background: transparent;
  color: var(--cwk-ink);
  font: inherit;
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.cwk-menu-item:hover {
  background: ${aliasVar('surfaceMuted')};
}

.cwk-menu-item:focus-visible {
  outline: 2px solid ${aliasVar('accent')};
  outline-offset: -2px;
}

.cwk-menu-item[aria-checked="true"] {
  color: ${aliasVar('accent')};
}

.cwk-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
}

.cwk-menu-trigger {
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.cwk-menu-trigger:focus-visible {
  outline: 2px solid ${aliasVar('accent')};
  outline-offset: 2px;
}

/* The dark ink is the readable shadow base on the dark surface; the alias layer
   cannot express a shadow colour, so the reviewed dark fallback is used here. */
body[data-ds-dark-theme] .cwk-menu {
  box-shadow: 0 6px 16px color-mix(in srgb, ${darkVar('ink')} 55%, transparent);
}
`

/** The shared sheet: the alias layer first, then the component rules. */
export const CWK_CSS = `${COWORK_THEME_CSS}\n${COMPONENT_CSS}`
