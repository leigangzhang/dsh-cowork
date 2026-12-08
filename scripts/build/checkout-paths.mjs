/**
 * Detect paths that make build output depend on its checkout directory.
 *
 * esbuild writes a `// <module path>` annotation before each bundled module.
 * The path is relative to the working directory unless a symlinked
 * `node_modules` is resolved to its real path, in which case it becomes
 * something like `../shared/node_modules/pkg/index.js`. `lib/client.js` then
 * differs between checkouts of the same commit, and so does `artifactSha256`.
 * Source maps carry the same paths in `sources`.
 *
 * `scripts/build/build-client.mjs` passes esbuild `--preserve-symlinks` so the
 * annotations stay inside the checkout; this module is the check that the
 * output really is path-independent, and `packArtifact` uses it to refuse a
 * tarball whose digest cannot be reproduced from another checkout.
 */
import { isAbsolute, resolve, sep } from 'node:path'

/**
 * Whether a path resolves inside the checkout root.
 *
 * @param {string} root Absolute checkout root.
 * @param {string} path Absolute or root-relative path.
 * @returns {boolean} True when the resolved path is `root` or below it.
 */
export function resolvesInside(root, path) {
  const absolute = resolve(root, path)
  return absolute === root || absolute.startsWith(`${root}${sep}`)
}

/**
 * Paths that would make one build output depend on where it was built.
 *
 * Only esbuild module annotations and the checkout root itself are considered;
 * bundled source text and legal comments are already stripped by the bundler.
 *
 * @param {string} content File content.
 * @param {string} root Absolute checkout root.
 * @returns {string[]} Human-readable problems; empty when path-independent.
 */
export function checkoutPathProblems(content, root) {
  const absoluteRoot = resolve(root)
  const problems = []
  if (content.includes(absoluteRoot)) problems.push(`embeds the absolute checkout path ${absoluteRoot}`)
  const seen = new Set()
  for (const line of content.split('\n')) {
    if (!line.startsWith('// ')) continue
    const reference = line.slice(3).trim()
    if (reference === '' || reference.startsWith('#')) continue
    const leaks = reference.startsWith('../') || reference.startsWith('..\\') || (isAbsolute(reference) && !resolvesInside(absoluteRoot, reference))
    if (!leaks || seen.has(reference)) continue
    seen.add(reference)
    problems.push(`module annotation ${reference} resolves outside the checkout`)
  }
  return problems
}

/**
 * Source-map entries that would make the map depend on the checkout directory.
 *
 * A relative entry is judged from the map's own directory, because esbuild
 * writes map sources relative to the output file.
 *
 * @param {string} content Raw `.map` JSON.
 * @param {string} root Absolute checkout root.
 * @param {string} mapDirectory Directory holding the map.
 * @returns {string[]} Human-readable problems; empty when path-independent.
 */
export function sourceMapPathProblems(content, root, mapDirectory) {
  let map
  try {
    map = JSON.parse(content)
  } catch {
    return []
  }
  if (!Array.isArray(map?.sources)) return []
  const absoluteRoot = resolve(root)
  const problems = []
  for (const source of map.sources) {
    if (typeof source !== 'string' || source === '') continue
    if (isAbsolute(source)) {
      problems.push(`source map entry ${source} is absolute`)
    } else if (!resolvesInside(absoluteRoot, resolve(mapDirectory, source))) {
      problems.push(`source map entry ${source} resolves outside the checkout`)
    }
  }
  return problems
}
