/**
 * The `standing-links` gate for the documents an agent reads before choosing a
 * plan: the root and directory `AGENTS.md` files, `README.md`, and the docs
 * index, policy, and architecture maps.
 *
 * A standing document points at the current plan through `plan/README.md` only.
 * Linking a frozen `plan/v0.x/` directory makes a closed version look current
 * and breaks when the directory is archived; a state word such as "待实现"
 * ("to be implemented") or "将来" ("in the future") describes a plan in a file
 * whose reader needs current behaviour. Both are judged from the document text.
 *
 * Image embeds are checked too: the README's screenshots live under
 * `docs/assets/`, not inside a version directory, so a fresh version cannot
 * orphan them.
 */

import { dirname, normalize } from 'node:path'

/** The documents this repository treats as standing context. */
export const STANDING_DOCS = Object.freeze([
  'AGENTS.md',
  'README.md',
  'src/AGENTS.md',
  'tests/AGENTS.md',
  'docs/AGENTS.md',
  'docs/README.md',
  'docs/architecture.md',
])

/** The one plan target a standing document may link. */
export const ALLOWED_PLAN_LINK = 'docs/plan/README.md'

/** Status words that describe a plan rather than current behaviour. */
export const STATUS_WORDS = Object.freeze(['待实现', '将来', '未来', '即将', '尚未实现'])

/** A local Markdown link or image, capturing its target. */
const LOCAL_LINK = /!?\[[^\]]*\]\(([^)]+)\)/gu

/**
 * Problems in the standing documents.
 *
 * @param {Array<{path: string, text: string}>} docs Standing document texts.
 * @returns {string[]} One problem per version-plan link or status word.
 */
export function standingLinkProblems(docs) {
  const problems = []
  for (const doc of docs) {
    problems.push(...versionLinkProblems(doc))
    problems.push(...statusWordProblems(doc))
  }
  return problems
}

/** Version-plan links in one document, with images counted as links. */
function versionLinkProblems(doc) {
  const problems = []
  for (const match of doc.text.matchAll(LOCAL_LINK)) {
    const target = localTarget(match[1])
    if (target === null) continue
    const resolved = normalize(`${dirname(doc.path)}/${target}`)
    if (resolved !== ALLOWED_PLAN_LINK && /^docs\/plan\/v\d+\.\d+\//u.test(resolved)) {
      problems.push(`${doc.path}: links a frozen version plan (${resolved}); link docs/plan/README.md instead`)
    }
  }
  return problems
}

/**
 * The repo-relative target of one Markdown link, or null for an external,
 * anchor-only, or absolute target.
 *
 * @param {string} raw Raw link target.
 * @returns {string|null} Path without anchor or query, or null when not local.
 */
function localTarget(raw) {
  let target = raw.trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
  else target = target.split(/\s+/u)[0]
  const path = target.split('#')[0].split('?')[0]
  if (path === '' || path.startsWith('#') || path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/iu.test(path)) return null
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Plan-era status words in one document. */
function statusWordProblems(doc) {
  const problems = []
  for (const word of STATUS_WORDS) {
    let index = doc.text.indexOf(word)
    while (index >= 0) {
      const line = doc.text.slice(0, index).split('\n').length
      problems.push(`${doc.path}:${String(line)}: uses the plan-era status word "${word}"; state current behaviour here`)
      index = doc.text.indexOf(word, index + word.length)
    }
  }
  return problems
}
