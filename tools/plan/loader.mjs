/**
 * Minimal TypeScript resolve hook for tools/plan.
 *
 * The same resolve hook shape tests/support/ts-hook.mjs and
 * tools/m12-migration-drill.mjs use: a `.js` sibling specifier retries `.ts`
 * so the plan domain modules load straight from source, without built `lib/`.
 */
import { register } from 'node:module'

const HOOK_SOURCE = [
  'export async function resolve(specifier, context, nextResolve) {',
  "  if (specifier.startsWith('.') && specifier.endsWith('.js')) {",
  "    try { return await nextResolve(specifier.slice(0, -3) + '.ts', context) } catch {}",
  '  }',
  '  return nextResolve(specifier, context)',
  '}',
].join('\n')

register(`data:text/javascript,${encodeURIComponent(HOOK_SOURCE)}`)
