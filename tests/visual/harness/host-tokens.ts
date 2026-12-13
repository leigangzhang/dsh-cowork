// fallow-ignore-file unused-file
/**
 * Host theme tokens for the harness (test-only).
 *
 * The real host publishes `--dsw-alias-*` on `<body>` in two palettes. Without
 * them the panel would take its `var(--dsw-…, fallback)` fallbacks — and the
 * few places that read a token without a fallback (`--dsw-alias-bg-base` on the
 * panel and inbox roots) would paint transparent. This module publishes the
 * same set the panel consumes, taken from the repository's theme table
 * (`src/client/theme.ts`) wherever a `--cwk-*` role owns the token, plus the
 * few host-only tokens the stylesheets address directly. The lab prototype did
 * the same in `web/src/styles.ts`.
 *
 * Multiple roles may share one alias (`accent`/`model`); the host publishes it
 * once, so the first role wins exactly like the lab.
 */
import {
  COWORK_ALIASES,
  COWORK_DARK_OVERRIDES,
  type CoworkColorRole,
} from '../../../src/client/theme.ts'

/** One host-only token pair. */
interface HostToken {
  readonly light: string
  readonly dark: string
}

/**
 * Tokens the panel reads directly instead of through a `--cwk-*` role.
 *
 * `bg-base` is the panel/inbox root fill (no CSS fallback), `bg-layer-2` and
 * `border-l3` back the raised surfaces and the stronger hairline, and
 * `brand-primary` drives the active-tab underline and focus ring. Values match
 * the light and dark palettes in `theme.ts`.
 */
const HOST_ONLY_TOKENS: Readonly<Record<string, HostToken>> = Object.freeze({
  'alias-bg-base': { light: '#ffffff', dark: '#12151a' },
  'alias-bg-layer-2': { light: '#f2f4f7', dark: '#1e222a' },
  'alias-border-l3': { light: '#d0d5dd', dark: '#353b47' },
  'alias-brand-primary': { light: '#3457d5', dark: '#7aaaff' },
  'alias-label-primary-bluish': { light: '#175cd3', dark: '#7aaaff' },
  'alias-specific-sidebar-fill': { light: '#ffffff', dark: '#171a20' },
  'alias-elevation-prominent': {
    light: '0 6px 16px rgba(16, 24, 40, 0.12)',
    dark: '0 6px 16px rgba(0, 0, 0, 0.5)',
  },
  'radius-sm': { light: '8px', dark: '8px' },
})

/** Append one declaration when the palette has not emitted the token yet. */
function pushToken(lines: string[], seen: Set<string>, token: string, value: string): void {
  if (seen.has(token)) return
  seen.add(token)
  lines.push(`  --dsw-${token}: ${value};`)
}

/** The light and dark host aliases, mounted on `<body>` by the harness entry. */
export function hostTokensCss(): string {
  const light: string[] = []
  const dark: string[] = []
  // Two independent sets: a token missing from one palette must still be
  // emitted by the other instead of inheriting the wrong block.
  const lightSeen = new Set<string>()
  const darkSeen = new Set<string>()
  for (const role of Object.keys(COWORK_ALIASES) as CoworkColorRole[]) {
    const alias = COWORK_ALIASES[role]
    pushToken(light, lightSeen, alias.token, alias.fallback)
    pushToken(dark, darkSeen, alias.token, COWORK_DARK_OVERRIDES[role])
  }
  for (const [token, values] of Object.entries(HOST_ONLY_TOKENS)) {
    pushToken(light, lightSeen, token, values.light)
    pushToken(dark, darkSeen, token, values.dark)
  }
  return [
    'body {',
    light.join('\n'),
    '}',
    'body[data-ds-dark-theme] {',
    dark.join('\n'),
    '}',
  ].join('\n')
}
