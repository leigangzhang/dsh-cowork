/**
 * Cowork theme layer: the one place that names the host tokens every surface
 * consumes.
 *
 * Design source: [.agents/skills/client-ui-write/references/styling.md] — a feature
 * style consumes `--dsw-alias-*` (or `--dsw-specific-*`) and keeps the design
 * value only as a `var()` fallback. `--cwk-*` is this repository's thin alias
 * layer: each role names exactly one host alias, so a host that renames or
 * drops an alias is edited here instead of in six stylesheets.
 *
 * Light and dark resolve through the same host alias. The dark block exists
 * only to change the fallback: a host that does not publish the alias still
 * gets a readable dark palette instead of the light one.
 */

/** The semantic colour roles shared by the panel and the work-item viewer. */
export type CoworkColorRole =
  | 'ink'
  | 'muted'
  | 'soft'
  | 'border'
  | 'borderSoft'
  | 'surface'
  | 'surfaceMuted'
  | 'page'
  | 'accent'
  | 'accentSoft'
  | 'success'
  | 'successSoft'
  | 'warn'
  | 'warnSoft'
  | 'danger'
  | 'dangerSoft'
  | 'model'
  | 'modelSoft'

/** One role: the host alias it consumes and the design fallback behind it. */
export interface CoworkAlias {
  /** Host alias name without the `--dsw-` prefix, e.g. `alias-label-primary`. */
  readonly token: string
  /** The design value used only when the host does not publish `token`. */
  readonly fallback: string
}

/**
 * Role → host alias. Order is the order the stylesheet writes them in.
 *
 * `model` has no host alias yet (token gap T1), so it degrades to the business
 * family exactly as the pre-M1 dark theme already did.
 */
export const COWORK_ALIASES: Readonly<Record<CoworkColorRole, CoworkAlias>> = Object.freeze({
  ink: { token: 'alias-label-primary', fallback: '#1f2329' },
  muted: { token: 'alias-label-secondary', fallback: '#475467' },
  soft: { token: 'alias-label-tertiary', fallback: '#98a2b3' },
  border: { token: 'alias-border-l2', fallback: '#e4e7ec' },
  borderSoft: { token: 'alias-border-l1', fallback: '#eef0f3' },
  surface: { token: 'alias-bg-layer-1', fallback: '#ffffff' },
  surfaceMuted: { token: 'alias-interactive-bg-hover', fallback: '#f2f4f7' },
  page: { token: 'alias-bg-document-preview', fallback: '#eef1f5' },
  accent: { token: 'alias-state-business-primary', fallback: '#175cd3' },
  accentSoft: { token: 'alias-state-business-tertiary', fallback: '#eff8ff' },
  success: { token: 'alias-state-success-primary', fallback: '#067647' },
  successSoft: { token: 'alias-state-success-tertiary', fallback: '#ecfdf3' },
  warn: { token: 'alias-state-warn-primary', fallback: '#b54708' },
  warnSoft: { token: 'alias-state-warn-tertiary', fallback: '#fffaeb' },
  danger: { token: 'alias-state-error-primary', fallback: '#b42318' },
  dangerSoft: { token: 'alias-state-error-tertiary', fallback: '#fef3f2' },
  model: { token: 'alias-state-business-primary', fallback: '#6941c6' },
  modelSoft: { token: 'alias-state-business-tertiary', fallback: '#f4f3ff' },
})

/**
 * Dark fallbacks per role. A host that publishes the alias ignores these; they
 * keep a host without the alias readable on the dark surface.
 */
export const COWORK_DARK_OVERRIDES: Readonly<Record<CoworkColorRole, string>> = Object.freeze({
  ink: '#e8eaed',
  muted: '#b6bcc6',
  soft: '#8b93a1',
  border: '#2a2f39',
  borderSoft: '#22262e',
  surface: '#171a20',
  surfaceMuted: '#1e222a',
  page: '#12151a',
  accent: '#7aaaff',
  accentSoft: '#1b2a44',
  success: '#4ade80',
  successSoft: '#14261b',
  warn: '#fbbf24',
  warnSoft: '#2a2110',
  danger: '#f87171',
  dangerSoft: '#2a1618',
  model: '#7aaaff',
  modelSoft: '#1b2a44',
})

/**
 * The radii the component layer may use, one host step per role.
 *
 * The runtime publishes the R4/R8/R12/R16/R20/R28 scale as `--dsw-radius-xs` …
 * `--dsw-radius-panel`; the role rules are in
 * [.agents/skills/client-ui-write/references/geometry.md](../../.agents/skills/client-ui-write/references/geometry.md). A
 * full-round pill is not one of those steps, so no role maps to it: a control
 * that needs one carries a reviewed literal instead of silently compressing to
 * the nearest step.
 */
const COWORK_RADII = Object.freeze({
  xs: { token: 'radius-xs', fallback: '4px' },
  sm: { token: 'radius-sm', fallback: '8px' },
  md: { token: 'radius-md', fallback: '12px' },
  lg: { token: 'radius-lg', fallback: '16px' },
  xl: { token: 'radius-xl', fallback: '20px' },
  panel: { token: 'radius-panel', fallback: '28px' },
})

/** Elements that carry the alias layer; the panel and the viewer roots. */
const COWORK_THEME_SCOPE = '.cw-root, .cwi-viewer, .cwi-list, .cwk-root'

/**
 * The dark selector list: the host dark-theme flag prefixes every surface root,
 * so a root never takes the dark fallback in light mode when the host publishes
 * no alias.
 */
const COWORK_DARK_SCOPE = COWORK_THEME_SCOPE.split(',')
  .map(selector => `body[data-ds-dark-theme] ${selector.trim()}`)
  .join(', ')

/** `var(--dsw-<token>, <fallback>)` for one alias. */
function aliasValue(alias: CoworkAlias): string {
  return `var(--dsw-${alias.token}, ${alias.fallback})`
}

/** One declaration block: `--cwk-<role>: var(--dsw-…, <fallback>)`. */
function aliasBlock(pick: (role: CoworkColorRole) => string): string {
  return (Object.keys(COWORK_ALIASES) as CoworkColorRole[])
    .map(role => `  --cwk-${role}: ${pick(role)};`)
    .join('\n')
}

/** The radius declarations, written once beside the colour aliases. */
function radiusBlock(): string {
  return Object.entries(COWORK_RADII)
    .map(([name, radius]) => `  --cwk-radius-${name}: var(--dsw-${radius.token}, ${radius.fallback});`)
    .join('\n')
}

/**
 * The theme stylesheet: alias + radius declarations on the surface roots and
 * their dark fallbacks. Text only; the caller mounts it as one style tag.
 */
export const COWORK_THEME_CSS = [
  `${COWORK_THEME_SCOPE} {`,
  aliasBlock(role => aliasValue(COWORK_ALIASES[role])),
  radiusBlock(),
  '}',
  `${COWORK_DARK_SCOPE} {`,
  aliasBlock(role => `var(--dsw-${COWORK_ALIASES[role].token}, ${COWORK_DARK_OVERRIDES[role]})`),
  '}',
].join('\n')
