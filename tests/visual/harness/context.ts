/**
 * Query parameters of the visual harness page (test-only).
 *
 * The lab prototype read the same three values from `location.search`; the
 * shell spec keeps that shape so a screenshot state is one URL:
 * `?theme=dark&session=<id>&sidebar=wide`.
 */

/** One harness page state. */
export interface HarnessContext {
  readonly theme: 'light' | 'dark'
  readonly sessionId: string
  /** CSS width for the right sidebar; null keeps the shell default. */
  readonly sidebarWidth: string | null
}

/** The sidebar's default width and the smallest width it may take. */
const SIDEBAR_MIN_PX = 360

/**
 * `wide` → 70%; a three/four digit number → pixels; `NN%` → window percentage;
 * anything else → null (the shell's default 34%). Adapted from the lab shell.
 */
export function readSidebarWidth(search: string): string | null {
  const raw = new URLSearchParams(search).get('sidebar')
  if (raw === null) return null
  if (raw === 'wide') return '70%'
  const px = /^(\d{3,4})(px)?$/u.exec(raw)
  if (px !== null) return `${Math.max(SIDEBAR_MIN_PX, Number(px[1]))}px`
  const pct = /^(\d{2})%$/u.exec(raw)
  if (pct !== null) return `${Math.min(90, Math.max(20, Number(pct[1])))}%`
  return null
}

/** Read the harness state from a page query string. */
export function readHarnessContext(search: string): HarnessContext {
  const params = new URLSearchParams(search)
  const session = params.get('session')?.trim() ?? ''
  return {
    theme: params.get('theme') === 'dark' ? 'dark' : 'light',
    sessionId: session === '' ? 'session-visual-shell' : session,
    sidebarWidth: readSidebarWidth(search),
  }
}
