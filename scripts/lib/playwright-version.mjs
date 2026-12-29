/**
 * Read the installed Playwright version without loading browser-lane modules.
 *
 * Heavy summaries run before `npm ci` and after a failed install, so this helper
 * may import Node built-ins only.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * Read the installed Playwright version or throw with the unreadable path.
 *
 * @param {string} [rootDir] Repository root that owns node_modules.
 * @returns {string} Version string.
 */
export function readPlaywrightVersion(rootDir = root) {
  const file = resolve(rootDir, 'node_modules/playwright/package.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const version = typeof parsed.version === 'string' ? parsed.version.trim() : ''
  if (version === '') throw new Error(`${file} is unreadable: version is missing`)
  return version
}
