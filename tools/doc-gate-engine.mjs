#!/usr/bin/env node
/**
 * Config-driven document gates, adapted from agent-workflow-kit's kitcheck engine.
 *
 * Checks live in tools/workflow.json. Every supported kind has one runner and one
 * invalid/valid self-test fixture; a check whose patterns match no file is rejected,
 * because a guard with no subject cannot fail.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { gitListedFiles } from '../scripts/lib/file-walk.mjs'

export const SUPPORTED_KINDS = [
  'budget',
  'required-sections',
  'forbidden-regex',
  'link-target',
  'publish-manifest',
  'skill-trigger',
  'docs-layout',
  'design-assets',
  'index-reachable',
  'kind-manifest',
]

export const MAX_FILE_BYTES = 2 * 1024 * 1024
const TRIGGER_PREFIX = /^Use (?:when|before|after|during)\b/
const SKIP_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', '.venv', 'venv', '__pycache__', 'node_modules',
  'dist', 'build', 'target', '.next', '.cache', '.mypy_cache', '.pytest_cache',
  'vendor', 'coverage', 'lib',
])

export function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

export function patternMatches(pattern, rel) {
  return globToRegex(pattern).test(rel)
}

function matchesAny(rel, patterns) {
  return patterns.some((pattern) => patternMatches(pattern, rel))
}

function corpusPaths(rootDir) {
  return gitListedFiles(rootDir)
}

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) out.push(...walkFiles(full))
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

function skippedByDirectory(rel) {
  return rel.split('/').slice(0, -1).some((segment) => SKIP_DIRECTORIES.has(segment))
}

/** Every candidate repo-relative path from git, or the walked tree without git. */
function candidatePaths(rootDir) {
  const listed = corpusPaths(rootDir)
  if (listed !== null) return listed.filter((rel) => !skippedByDirectory(rel))
  return walkFiles(rootDir).map((full) => relative(rootDir, full).split(sep).join('/')).sort()
}

/** Text of one selected input, or null when it is too large or binary. */
function readCorpusText(rootDir, rel) {
  const full = join(rootDir, rel)
  try {
    if (lstatSync(full).size > MAX_FILE_BYTES) return null
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') {
      throw new Error(`document gate input "${rel}" is missing from the worktree`)
    }
    throw error
  }
  let bytes
  try {
    bytes = readFileSync(full)
  } catch (error) {
    throw new Error(`document gate cannot read input "${rel}": ${error.message}`)
  }
  return bytes.includes(0) ? null : bytes.toString('utf8')
}

export function iterPaths(rootDir, patterns, exclude = []) {
  return candidatePaths(rootDir).filter((rel) => matchesAny(rel, patterns) && !matchesAny(rel, exclude))
}

export function iterFiles(rootDir, patterns, exclude = []) {
  const out = []
  for (const rel of iterPaths(rootDir, patterns, exclude)) {
    const text = readCorpusText(rootDir, rel)
    if (text !== null) out.push([rel, text])
  }
  return out
}

export function countLines(text) {
  if (text === '') return 0
  return (text.match(/\n/g) ?? []).length + (text.endsWith('\n') ? 0 : 1)
}

export function countWords(text) {
  return text.trim() === '' ? 0 : text.trim().split(/\s+/).length
}

export function sectionBody(text, heading) {
  const body = []
  let inside = false
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) {
      if (inside) break
      inside = line === heading
      continue
    }
    if (inside) body.push(line)
  }
  return body
}

function sectionVariants(section, check) {
  const variants = typeof section === 'string' ? [section] : Array.isArray(section) ? section : []
  if (variants.length === 0 || variants.some((value) => typeof value !== 'string' || !value.startsWith('## '))) {
    throw new Error(`check ${check.id}: each sections entry must be a heading or a non-empty list of headings`)
  }
  return variants
}

export function checkBudget(rootDir, check) {
  const limits = []
  for (const field of ['maxLines', 'maxWords', 'maxBytes']) {
    const value = check[field]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 1) throw new Error(`check ${check.id}: ${field} must be a positive integer`)
    limits.push([field, value])
  }
  if (limits.length === 0) throw new Error(`check ${check.id}: needs maxLines, maxWords, or maxBytes`)
  const violations = []
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    for (const [field, limit] of limits) {
      const counted = field === 'maxLines'
        ? countLines(text)
        : field === 'maxWords'
          ? countWords(text)
          : Buffer.byteLength(text, 'utf8')
      const unit = field === 'maxLines' ? 'lines' : field === 'maxWords' ? 'words' : 'bytes'
      if (counted > limit) violations.push(`${rel}: ${counted} ${unit}, budget is ${limit}`)
    }
  }
  return violations
}

export function checkRequiredSections(rootDir, check) {
  if (!Array.isArray(check.sections) || check.sections.length === 0) {
    throw new Error(`check ${check.id}: sections must be a non-empty list`)
  }
  const minimum = check.minBodyLines ?? 1
  if (!Number.isInteger(minimum) || minimum < 1) throw new Error(`check ${check.id}: minBodyLines must be positive`)
  const violations = []
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    const headings = text.split('\n').filter((line) => line.startsWith('## '))
    for (const section of check.sections) {
      const variants = sectionVariants(section, check)
      const matched = variants.find((variant) => headings.includes(variant))
      if (matched === undefined) {
        violations.push(`${rel}: missing section ${variants.map((value) => `'${value}'`).join(' or ')}`)
        continue
      }
      const filled = sectionBody(text, matched).filter((line) => line.trim() !== '')
      if (filled.length < minimum) violations.push(`${rel}: section '${matched}' has an empty body`)
    }
  }
  return violations
}

function linkPathPrefixes(check) {
  if (check.linkPathPrefixes === undefined) return []
  if (!Array.isArray(check.linkPathPrefixes) || check.linkPathPrefixes.some((prefix) => typeof prefix !== 'string' || prefix === '')) {
    throw new Error(`check ${check.id}: linkPathPrefixes must be a list of non-empty paths`)
  }
  return check.linkPathPrefixes
}

function matchesLinkPrefix(path, prefix) {
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  return path === base || path.startsWith(`${base}/`)
}

function compileForbiddenRegex(check, pattern) {
  try {
    return [pattern, new RegExp(pattern)]
  } catch (error) {
    throw new Error(`check ${check.id}: invalid regex ${pattern}: ${error.message}`)
  }
}

function compileForbiddenRegexes(check) {
  if (!Array.isArray(check.regex) || check.regex.length === 0) {
    throw new Error(`check ${check.id}: regex must be a non-empty list`)
  }
  return check.regex.map((pattern) => compileForbiddenRegex(check, pattern))
}

const HTTP_URL = /https?:\/\/[^\s<>()[\]"'`]+/giu

/** This repository's public hosts and names; any URL naming them stays checked. */
const REPOSITORY_OWNER = 'leigangzhang'
const REPOSITORY_NAME = 'dsh-cowork'
const REPOSITORY_HOSTS = Object.freeze(['github.com', 'githubusercontent.com', 'github.dev', 'github.io'])
const REPOSITORY_WORDS = /leigangzhang|dsh-cowork|(?<![\w-])(?:github\.com|githubusercontent\.com|github\.dev|github\.io)(?![\w-])/iu
const URL_GLUE = /[,;，；\\]/u
const PLAN_PATHS = /^(?:v\d+(?:\.\d+)*|plan(?:\.md)?|handoff(?:\.md)?|readme\.md|contract\.md)$/iu
const PLAN_TAIL_START = /^[a-z0-9_-]/iu

/** Whether the check explicitly opts into the narrow external-URL exemption. */
function allowsExternalUrls(check) {
  if (check.allowExternalUrls === undefined) return false
  if (typeof check.allowExternalUrls !== 'boolean') {
    throw new Error(`check ${check.id}: allowExternalUrls must be a boolean`)
  }
  return check.allowExternalUrls
}

/** Lowercase hostname without trailing-root dots. */
function normalizedHostname(hostname) {
  return hostname.toLowerCase().replace(/\.+$/u, '')
}

/** GitHub-hosted URL forms can point back into this repository, so they stay checked. */
function isRepositoryHost(hostname) {
  const host = normalizedHostname(hostname)
  return REPOSITORY_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/** Whether a hostname is an IP, local name, or otherwise not a public DNS name. */
function isNetworkOrLocalHost(hostname) {
  return isIP(hostname) !== 0 || hostname.includes(':') || hostname.includes('%')
    || hostname === 'localhost' || hostname.endsWith('.localhost') || !hostname.includes('.')
}

/** One ASCII hostname label without empty, punycode, or malformed forms. */
function isValidHostLabel(label) {
  if (label === '' || /^xn--/iu.test(label)) return false
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label)
}

/** Only a plain public DNS hostname qualifies; IPs and local names never do. */
function isOrdinaryPublicHost(hostname) {
  if (hostname !== normalizedHostname(hostname) || isNetworkOrLocalHost(hostname)) return false
  const labels = hostname.split('.')
  return labels.every(isValidHostLabel) && !/^\d+$/u.test(labels.at(-1))
}

/** Raw authority between the scheme and the first path/query/hash delimiter. */
function authorityOf(candidate) {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/iu.exec(candidate)
  return match === null ? '' : match[1]
}

/** Whether a path tail after `docs/plan/` looks like this repository's frozen plan layout. */
function isRepositoryPlanTail(tail) {
  if (!PLAN_TAIL_START.test(tail)) return true
  const path = tail.split(/[?#\s,;，；]/u)[0]
  return path.split('/').some((segment) => PLAN_PATHS.test(segment.replace(/\.+$/u, '')))
}

/** Whether any decoded `docs/plan/` segment ends in this repository's plan layout. */
function hasRepositoryPlanShape(decoded) {
  const marker = /docs\/plan\//gu
  let match
  while ((match = marker.exec(decoded)) !== null) {
    if (isRepositoryPlanTail(decoded.slice(match.index + match[0].length))) return true
  }
  return false
}

/** Raw authority is a bare host, with no credentials, brackets, port, or escapes. */
function isPlainAuthority(authority) {
  return authority !== '' && !/[@:[\]%]/u.test(authority)
}

/** Whether decoded text nests another URL or scheme-relative path. */
function hasNestedUrl(decoded) {
  const afterScheme = decoded.replace(/^https?:\/\//u, '')
  return afterScheme.includes('://') || afterScheme.includes('//')
}

/** Parse one plain http(s) URL, rejecting ambiguous or credentialed forms. */
function parseExternalUrl(candidate) {
  if (URL_GLUE.test(candidate) || !isPlainAuthority(authorityOf(candidate))) return null
  let url
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (!/^https?:$/u.test(url.protocol)) return null
  if (url.username !== '' || url.password !== '' || url.port !== '') return null
  return url
}

/** Whether decoded text still names this repository or another URL. */
function hasRepositoryReference(decoded) {
  return REPOSITORY_WORDS.test(decoded) || hasNestedUrl(decoded) || hasRepositoryPlanShape(decoded)
}

/** Decoded text of a complete, unambiguous external http(s) URL, or null. */
function allowedExternalUrl(candidate) {
  const url = parseExternalUrl(candidate)
  if (url === null) return null
  const host = url.hostname.toLowerCase()
  if (!isOrdinaryPublicHost(host) || isRepositoryHost(host)) return null
  const decoded = decodeFragment(candidate).toLowerCase()
  if (hasRepositoryReference(decoded)) return null
  return decoded
}

/** A complete, unambiguous external http(s) URL is not a repository plan reference. */
function isAllowedExternalUrl(candidate) {
  return allowedExternalUrl(candidate) !== null
}

/** Remove allowed external URLs so neither literal text nor decoded fragments inside them match. */
function withoutAllowedExternalUrls(line) {
  return line.replace(HTTP_URL, (candidate) => (isAllowedExternalUrl(candidate) ? ' ' : candidate))
}

function forbiddenLineErrors(rel, text, compiled, allowExternalUrls) {
  const violations = []
  text.split('\n').forEach((line, index) => {
    const checked = allowExternalUrls ? withoutAllowedExternalUrls(line) : line
    for (const [pattern, regex] of compiled) {
      if (regex.test(checked)) violations.push(`${rel}:${index + 1}: matches forbidden pattern '${pattern}'`)
    }
  })
  return violations
}

const FRAGMENT_DELIMITERS = /[\s<>()[\]"'`]+/
const ESCAPED_PUNCTUATION = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g
const NUMERIC_ENTITY = /&#(?:(\d+)|[xX]([0-9a-fA-F]+));/g
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g
const PATH_LOCATION_START = /[#?]/

/** Decode each valid run of percent-encoded bytes; malformed escapes stay literal. */
function decodePercent(fragment) {
  return fragment.replace(PERCENT_RUN, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

/** One decoding pass: percent escapes, numeric entities, `&sol;`, escaped punctuation. */
function decodeFragmentPass(fragment) {
  let decoded = decodePercent(fragment)
  decoded = decoded.replace(NUMERIC_ENTITY, (entity, decimal, hex) => {
    const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
  decoded = decoded.replace(/&sol;/g, '/')
  return decoded.replace(ESCAPED_PUNCTUATION, '$1')
}

/** Decode percent escapes, numeric entities, `&sol;`, and escaped punctuation. */
function decodeFragment(fragment) {
  let current = fragment
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decodeFragmentPass(current)
    if (next === current) return current
    current = next
  }
  return current
}

/** Path-looking pieces of one line, decoded once and split on delimiters. */
function pathFragments(line) {
  return decodeFragment(line)
    .split(FRAGMENT_DELIMITERS)
    .map((piece) => piece.split(PATH_LOCATION_START)[0])
    .filter((pathPart) => pathPart !== '')
}

/** Repo-relative forms of a fragment: from the repository root and its own directory. */
function fragmentPaths(fragment, fromRel) {
  return [
    normalize(fragment.replace(/^\/+/, '')),
    normalize(join(dirname(fromRel), fragment)),
  ]
}

/** Escape a literal prefix for use inside a regular expression. */
function escapeLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Segment-boundary matchers for each forbidden prefix. */
function forbiddenSegmentMatchers(prefixes) {
  return prefixes.map((prefix) => {
    const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
    return { prefix, pattern: new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeLiteral(base)}(?:/|$)`) }
  })
}

/** The first forbidden prefix matched by direct normalization or a contained segment, with its path. */
function forbiddenPrefixFor(fragment, fromRel, prefixes, segmentMatchers) {
  const candidates = fragmentPaths(fragment, fromRel)
  for (const candidate of candidates) {
    const direct = prefixes.find((prefix) => matchesLinkPrefix(candidate, prefix))
    if (direct !== undefined) return { prefix: direct, path: candidate }
  }
  for (const candidate of candidates) {
    const segment = segmentMatchers.find(({ pattern }) => pattern.test(candidate))
    if (segment !== undefined) return { prefix: segment.prefix, path: candidate }
  }
  return undefined
}

/** Base inline-link check; reports once per resolved link path. */
function forbiddenLinkErrors(rel, text, prefixes, seen) {
  if (prefixes.length === 0) return []
  const violations = []
  for (const link of localLinkTargets(text, rel)) {
    const matched = prefixes.find((prefix) => matchesLinkPrefix(link.path, prefix))
    if (matched === undefined) continue
    const key = `${matched}\0${link.path}`
    if (seen.has(key)) continue
    seen.add(key)
    violations.push(`${rel}: link target resolves to forbidden path '${matched}': ${link.target}`)
  }
  return violations
}

function forbiddenFragmentErrors(rel, text, prefixes, seen, allowExternalUrls) {
  if (prefixes.length === 0) return []
  const segmentMatchers = forbiddenSegmentMatchers(prefixes)
  const violations = []
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const checked = allowExternalUrls ? withoutAllowedExternalUrls(line) : line
    for (const fragment of pathFragments(checked)) {
      const match = forbiddenPrefixFor(fragment, rel, prefixes, segmentMatchers)
      if (match === undefined) continue
      const key = `${match.prefix}\0${match.path}`
      if (seen.has(key)) continue
      seen.add(key)
      violations.push(`${rel}: text resolves to forbidden path '${match.prefix}': ${fragment}`)
    }
  }
  return violations
}

export function checkForbiddenRegex(rootDir, check) {
  const compiled = compileForbiddenRegexes(check)
  const prefixes = linkPathPrefixes(check)
  const allowExternalUrls = allowsExternalUrls(check)
  const violations = []
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    const seen = new Set()
    violations.push(...forbiddenLineErrors(rel, text, compiled, allowExternalUrls))
    violations.push(...forbiddenLinkErrors(rel, text, prefixes, seen))
    violations.push(...forbiddenFragmentErrors(rel, text, prefixes, seen, allowExternalUrls))
  }
  return violations
}

function addLocalLinkTarget(targets, rawTarget, fromRel) {
  let target = rawTarget.trim()
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
  else target = target.split(/\s+/)[0]
  const pathPart = target.split('#')[0].split('?')[0]
  if (!pathPart || pathPart.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(pathPart) || pathPart.startsWith('//')) return
  let decoded = pathPart
  try { decoded = decodeURIComponent(pathPart) } catch {}
  targets.push({ target, path: normalize(join(dirname(fromRel), decoded)) })
}

/**
 * Local inline link targets in Markdown text, resolved from the linking file.
 *
 * Only inline links count; reference definitions, fenced examples, and CSS
 * attribute selectors are plain text to this check.
 *
 * @param {string} text Markdown text.
 * @param {string} fromRel Repo-relative path of the file the links appear in.
 * @returns {{ target: string, path: string }[]} Raw targets and repo-relative paths.
 */
export function localLinkTargets(text, fromRel) {
  const targets = []
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) addLocalLinkTarget(targets, match[1], fromRel)
  return targets
}

export function checkLinkTarget(rootDir, check) {
  const violations = []
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    for (const link of localLinkTargets(text, rel)) {
      if (!existsSync(resolve(rootDir, link.path))) violations.push(`${rel}: link target does not exist: ${link.target}`)
    }
  }
  return violations
}

export function checkPublishManifest(rootDir, check) {
  if (typeof check.manifest !== 'string' || check.manifest === '') throw new Error(`check ${check.id}: manifest is required`)
  const manifestPath = resolve(rootDir, check.manifest)
  if (!existsSync(manifestPath)) throw new Error(`check ${check.id}: manifest not found: ${check.manifest}`)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`check ${check.id}: cannot read ${check.manifest}: ${error.message}`)
  }
  if (typeof manifest !== 'object' || manifest === null || !Array.isArray(manifest.public) || manifest.public.length === 0) {
    throw new Error(`check ${check.id}: manifest needs a non-empty public list`)
  }
  const violations = []
  const declared = []
  manifest.public.forEach((pattern, index) => {
    if (typeof pattern !== 'string' || pattern === '') {
      violations.push(`${check.manifest} public[${index}]: must be a non-empty string`)
      return
    }
    if (/[*?\[]/.test(pattern)) {
      violations.push(`${check.manifest} public[${index}] '${pattern}': publication is a per-file promise; do not publish a directory`)
    }
    declared.push([pattern, 'public'])
  })
  const internal = manifest.internal ?? []
  if (!Array.isArray(internal)) throw new Error(`check ${check.id}: manifest internal must be a list`)
  internal.forEach((entry, index) => {
    const label = `${check.manifest} internal[${index}]`
    if (typeof entry !== 'object' || entry === null) {
      violations.push(`${label}: not an object`)
      return
    }
    if (typeof entry.pattern !== 'string' || entry.pattern === '') {
      violations.push(`${label}: missing non-empty pattern`)
      return
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      violations.push(`${label} '${entry.pattern}': missing reason`)
    }
    declared.push([entry.pattern, 'internal'])
  })
  const seen = new Set()
  for (const [pattern] of declared) {
    if (seen.has(pattern)) violations.push(`${check.manifest}: pattern '${pattern}' is declared twice`)
    seen.add(pattern)
  }
  const corpus = iterFiles(rootDir, check.patterns, check.exclude).map(([rel]) => rel)
  for (const [pattern, side] of declared) {
    if (side === 'public' && !corpus.some((rel) => patternMatches(pattern, rel))) {
      violations.push(`${check.manifest}: public pattern '${pattern}' matches no file`)
    }
  }
  for (const rel of corpus) {
    const hits = declared.filter(([pattern]) => patternMatches(pattern, rel))
    if (hits.length === 0) violations.push(`${rel}: matches no declared pattern — classify it public or internal in ${check.manifest}`)
    else if (hits.length > 1) violations.push(`${rel}: matches ${hits.length} declarations — a file has exactly one class`)
  }
  return violations
}

function frontMatter(text) {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return null
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  return end > 0 ? { lines: lines.slice(1, end), end } : null
}

function hasSkillBody(text, front) {
  return text.split('\n').slice(front.end + 1).join('\n').trim() !== ''
}

function skillMetaFields(meta) {
  const fields = {}
  for (const line of meta.lines) {
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const key = line.slice(0, separator).trim()
    if (key === 'name' || key === 'description') fields[key] = line.slice(separator + 1).trim()
  }
  return fields
}

function skillFieldErrors(rel, fields) {
  const violations = []
  if (!fields.name) violations.push(`${rel}: front matter has no name:`)
  else if (fields.name !== rel.split('/').at(-2)) violations.push(`${rel}: front matter name '${fields.name}' disagrees with its directory`)
  if (!fields.description) violations.push(`${rel}: front matter has no description:, so the skill has no load trigger`)
  else if (!TRIGGER_PREFIX.test(fields.description)) {
    violations.push(`${rel}: description must open with when the skill loads ('Use when' / 'Use before' / 'Use after' / 'Use during'), not a summary`)
  }
  return violations
}

export function checkSkillTrigger(rootDir, check) {
  const violations = []
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    const meta = frontMatter(text)
    if (meta === null) {
      violations.push(`${rel}: no front-matter block, so nothing declares when it loads`)
      continue
    }
    violations.push(...skillFieldErrors(rel, skillMetaFields(meta)))
    if (!hasSkillBody(text, meta)) violations.push(`${rel}: skill body is empty; a skill must carry a non-empty procedure or reference`)
  }
  return violations
}

export function checkDocsLayout(rootDir, check) {
  const violations = []
  for (const [rel] of iterFiles(rootDir, check.patterns, check.exclude)) {
    violations.push(...docsLayoutProblems(rel))
  }
  return violations
}

/** Diagnose one path against the two-tier docs layout (root pages and versioned records). */
function docsLayoutProblems(rel) {
  const rootRecord = rootRecordProblem(rel)
  if (rootRecord !== null) return [rootRecord]
  const removedDir = removedDirectoryProblem(rel)
  if (removedDir !== null) return [removedDir]
  if (!rel.startsWith('docs/plan/') || rel === 'docs/plan/README.md') return []
  return planLayoutProblems(rel)
}

/** A record at the docs root belongs under a version's handoff directory. */
function rootRecordProblem(rel) {
  return /^docs\/[^/]+_(?:HANDOFF|RESULT|RECON)\.md$/.test(rel)
    ? `${rel} belongs under docs/plan/v*/handoff/`
    : null
}

/** A path under a removed docs directory names the pool that now owns it. */
function removedDirectoryProblem(rel) {
  if (rel.startsWith('docs/archived/') || rel.startsWith('docs/handoffs/') || rel.startsWith('docs/handoff/')) {
    return `${rel} uses a removed record directory; use docs/plan/v*/handoff/`
  }
  if (rel.startsWith('docs/design/') || rel.startsWith('docs/ui/')) {
    return `${rel} uses a removed pool directory; design records live under docs/plan/v*/design/ and UI rules under .agents/skills/client-ui-write/references/`
  }
  if (rel.startsWith('docs/discussion/')) {
    return `${rel} is a discussion working file; keep it under .dsh-cowork/discussion/`
  }
  return null
}

/** Diagnose one file under `docs/plan/` against the version-directory contract. */
function planLayoutProblems(rel) {
  const versioned = rel.match(/^docs\/plan\/v[0-9]+\.[0-9]+\/(.+)$/)
  if (versioned === null) return [`${rel} must live at docs/plan/README.md or under docs/plan/v<major>.<minor>/`]
  const rest = versioned[1]
  if (rest === 'PLAN.md' || rest === 'contract.md') return []
  if (rest.startsWith('handoff/')) return handoffLayoutProblems(rel, rest)
  if (rest.startsWith('design/')) return designLayoutProblems(rel, rest)
  return [`${rel} is not PLAN.md, contract.md, a handoff record, or a design record`]
}

/** A handoff slot only holds handoff, result, and reconnaissance records. */
function handoffLayoutProblems(rel, rest) {
  return /_(?:HANDOFF|RESULT|RECON)\.md$/.test(rest)
    ? []
    : [`${rel} is not a handoff, result, or reconnaissance record`]
}

/** A design slot holds one `<feature>/<name>.md` page or its `<feature>/assets/` files. */
function designLayoutProblems(rel, rest) {
  if (rest === 'design/README.md') return []
  const parts = rel.split('/')
  if (/-v\d+(?=[.-])/i.test(parts.at(-1))) {
    return [`${rel} keeps an obsolete version suffix; only the current design belongs in git`]
  }
  if (rel.endsWith('.md')) {
    return parts.length === 6 ? [] : [`${rel} must live at docs/plan/v*/design/<feature>/<name>.md`]
  }
  return parts.length >= 7 && parts[5] === 'assets'
    ? []
    : [`${rel} must live under docs/plan/v*/design/<feature>/assets/`]
}

export function checkDesignAssets(rootDir, check) {
  const violations = []
  const localRef = /(?:src|href)\s*=\s*["']([^"']+)["']/gi
  for (const [rel, text] of iterFiles(rootDir, check.patterns, check.exclude)) {
    for (const match of text.matchAll(localRef)) {
      let target = match[1].trim()
      if (!target || target.startsWith('#') || target.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      target = target.split('#')[0].split('?')[0]
      if (!target) continue
      if (target.startsWith('/')) continue
      const resolved = relative(rootDir, resolve(rootDir, dirname(rel), target)).split(sep).join('/')
      if (resolved.startsWith('..')) {
        violations.push(`${rel}: local asset escapes the repository: ${match[1]}`)
      } else if (!existsSync(resolve(rootDir, resolved))) {
        violations.push(`${rel}: local asset does not exist: ${match[1]}`)
      }
    }
  }
  return violations
}

export function checkIndexReachable(rootDir, check) {
  if (typeof check.index !== 'string' || check.index === '') throw new Error(`check ${check.id}: index is required`)
  const indexPath = resolve(rootDir, check.index)
  if (!existsSync(indexPath)) throw new Error(`check ${check.id}: index not found: ${check.index}`)
  const text = readFileSync(indexPath, 'utf8')
  const linked = new Set(localLinkTargets(text, check.index).map((link) => link.path))

  const required = new Set()
  if (check.manifest) {
    const manifestPath = resolve(rootDir, check.manifest)
    if (!existsSync(manifestPath)) throw new Error(`check ${check.id}: manifest not found: ${check.manifest}`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!Array.isArray(manifest.public)) throw new Error(`check ${check.id}: manifest public must be a list`)
    for (const entry of manifest.public) {
      if (typeof entry === 'string' && entry !== '' && !/[*?\[]/.test(entry)) required.add(entry)
    }
  }
  if (Array.isArray(check.rootPatterns)) {
    for (const [rel] of iterFiles(rootDir, check.rootPatterns, check.exclude)) {
      if (rel.split('/').length === 2) required.add(rel)
    }
  }
  const excluded = new Set(check.requiredExclude ?? [])
  const violations = []
  for (const rel of required) {
    if (!excluded.has(rel) && !linked.has(rel)) violations.push(`${rel}: not reachable from ${check.index}`)
  }
  return violations
}

export function checkKindManifest(rootDir, check) {
  if (typeof check.manifest !== 'string' || check.manifest === '') throw new Error(`check ${check.id}: manifest is required`)
  const manifestPath = resolve(rootDir, check.manifest)
  if (!existsSync(manifestPath)) throw new Error(`check ${check.id}: manifest not found: ${check.manifest}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!Array.isArray(manifest.kinds) || manifest.kinds.length === 0) throw new Error(`check ${check.id}: kinds must be a non-empty list`)
  if (!Array.isArray(manifest.assignments) || manifest.assignments.length === 0) throw new Error(`check ${check.id}: assignments must be a non-empty list`)
  const kinds = new Set(manifest.kinds)
  let checksById = null
  if (check.declaredIn) {
    const configPath = resolve(rootDir, check.declaredIn)
    if (!existsSync(configPath)) throw new Error(`check ${check.id}: declaredIn not found: ${check.declaredIn}`)
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    checksById = new Map((config.checks ?? []).map((item) => [item.id, item]))
  }
  const violations = []
  const assignments = manifest.assignments.map((assignment, index) => {
    if (!kinds.has(assignment.kind)) violations.push(`${check.manifest} assignments[${index}]: unknown kind '${assignment.kind}'`)
    if (!Array.isArray(assignment.patterns) || assignment.patterns.length === 0) {
      violations.push(`${check.manifest} assignments[${index}]: missing patterns`)
    }
    if (assignment.skeletonCheck) {
      const skeleton = checksById?.get(assignment.skeletonCheck)
      if (!skeleton) violations.push(`${check.manifest} assignments[${index}]: skeletonCheck '${assignment.skeletonCheck}' is not a declared check`)
      else if (skeleton.kind !== 'required-sections') {
        violations.push(`${check.manifest} assignments[${index}]: skeletonCheck '${assignment.skeletonCheck}' is not a required-sections check`)
      }
    }
    return assignment
  })
  const used = new Set()
  for (const [rel] of iterFiles(rootDir, check.patterns, check.exclude)) {
    const hits = assignments
      .map((assignment, index) => ({ assignment, index }))
      .filter(({ assignment }) => matchesAny(rel, assignment.patterns ?? []) && !matchesAny(rel, assignment.exclude ?? []))
    if (hits.length === 0) violations.push(`${rel}: matches no declared kind`)
    else if (hits.length > 1) violations.push(`${rel}: matches ${hits.length} kinds: ${hits.map(({ assignment }) => assignment.kind).join(', ')}`)
    else used.add(hits[0].index)
  }
  assignments.forEach((assignment, index) => {
    if (!used.has(index)) violations.push(`${check.manifest} assignments[${index}] (${assignment.kind}) matches no file`)
  })
  return violations
}

const RUNNERS = {
  budget: checkBudget,
  'required-sections': checkRequiredSections,
  'forbidden-regex': checkForbiddenRegex,
  'link-target': checkLinkTarget,
  'publish-manifest': checkPublishManifest,
  'skill-trigger': checkSkillTrigger,
  'docs-layout': checkDocsLayout,
  'design-assets': checkDesignAssets,
  'index-reachable': checkIndexReachable,
  'kind-manifest': checkKindManifest,
}

export function validateConfig(config) {
  const errors = []
  if (!config || typeof config !== 'object') return ['workflow config must be an object']
  if (config.version !== 1) errors.push(`workflow version must be 1, got ${config.version}`)
  if (!Array.isArray(config.surfaces) || config.surfaces.length === 0) errors.push('workflow must declare at least one surface')
  else {
    const names = new Set()
    for (const surface of config.surfaces) {
      if (!surface?.name) errors.push('workflow surface with empty name')
      else if (names.has(surface.name)) errors.push(`duplicate workflow surface name: ${surface.name}`)
      else names.add(surface.name)
      if (!Array.isArray(surface?.patterns) || surface.patterns.length === 0) errors.push(`surface ${surface?.name ?? '(unnamed)'} needs patterns`)
      if (!Array.isArray(surface?.evidence) || surface.evidence.length === 0) errors.push(`surface ${surface?.name ?? '(unnamed)'} needs evidence`)
      if (typeof surface?.why !== 'string' || surface.why.trim() === '') errors.push(`surface ${surface?.name ?? '(unnamed)'} needs why`)
    }
  }
  if (!Array.isArray(config.checks) || config.checks.length === 0) errors.push('workflow must declare at least one check')
  else {
    const ids = new Set()
    for (const check of config.checks) {
      if (!check?.id) errors.push('document check with empty id')
      else if (ids.has(check.id)) errors.push(`duplicate document check id: ${check.id}`)
      else ids.add(check.id)
      if (!SUPPORTED_KINDS.includes(check?.kind)) errors.push(`check ${check?.id ?? '(unnamed)'} has unsupported kind ${check?.kind}`)
      if (!Array.isArray(check?.patterns) || check.patterns.length === 0) errors.push(`check ${check?.id ?? '(unnamed)'} needs patterns`)
      if (check?.exclude !== undefined && !Array.isArray(check.exclude)) errors.push(`check ${check?.id ?? '(unnamed)'} exclude must be a list`)
    }
  }
  return errors
}

export function runChecks(rootDir, checks) {
  const results = []
  for (const check of checks) {
    const runner = RUNNERS[check.kind]
    if (!runner) throw new Error(`check ${check.id}: unsupported kind ${check.kind}`)
    const matched = iterFiles(rootDir, check.patterns, check.exclude).length
    let violations = runner(rootDir, check)
    if (matched === 0) violations = [`no file matched ${JSON.stringify(check.patterns)}: a check with no subject cannot fail`, ...violations]
    results.push([check.id, violations])
  }
  return results
}

export function loadConfig(path) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error.message}`)
  }
  const errors = validateConfig(config)
  if (errors.length > 0) throw new Error(errors.join('\n'))
  return config
}

export function selectChecks(config, paths) {
  return config.checks.filter((check) => paths.some((rel) =>
    matchesAny(rel, check.patterns) && !matchesAny(rel, check.exclude ?? []),
  ))
}

export function changedPaths(rootDir, base, worktreeOnly = false) {
  const git = (args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' }).trim()
  const paths = new Set()
  if (!worktreeOnly) {
    const mergeBase = git(['merge-base', base, 'HEAD'])
    for (const line of git(['diff', '--name-status', '--find-renames', mergeBase, 'HEAD']).split('\n')) {
      if (!line) continue
      const fields = line.split('\t')
      if (fields.length >= 2) paths.add(fields.at(-1))
    }
  }
  for (const line of git(['status', '--porcelain', '--untracked-files=all']).split('\n')) {
    if (line.length < 4) continue
    let path = line.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ').at(-1)
    paths.add(path)
  }
  return [...paths].sort()
}

export function listChecks(checks) {
  for (const check of checks) console.log(`  ${check.id}  (${check.kind})  ${check.why ?? ''}`)
}

function writeFixtures(files) {
  const dir = mkdtempSync(join(tmpdir(), 'doc-gate-self-'))
  for (const [rel, text] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text, 'utf8')
  }
  return dir
}

function withFixtures(files, fn) {
  const dir = writeFixtures(files)
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Section skeletons outside the per-kind self-test need their own negative
// controls: a pattern that stopped matching its home would pass silently.
const REQUIRED_SECTION_PROBES = [
  ['handoff-merge-order', {
    id: 'self-e-handoff',
    kind: 'required-sections',
    patterns: ['docs/plan/*/handoff/ENGINEERING_E*_HANDOFF.md'],
    sections: ['## 并行与合并顺序'],
    minBodyLines: 1,
  },
  { 'docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md': '# E1\n\n## 范围\n\nOnly this step.\n' },
  { 'docs/plan/v0.4/handoff/ENGINEERING_E1_HANDOFF.md': '# E1\n\n## 并行与合并顺序\n\nW1: E1 → E8 → E3.\n' }],
  ['result-metrics', {
    id: 'self-e-result',
    kind: 'required-sections',
    patterns: ['docs/plan/*/handoff/ENGINEERING_E*_RESULT.md'],
    sections: ['## 交付度量'],
    minBodyLines: 1,
  },
  { 'docs/plan/v0.4/handoff/ENGINEERING_E1_RESULT.md': '# E1\n\n## 实际改动\n\nOnly this step.\n' },
  { 'docs/plan/v0.4/handoff/ENGINEERING_E1_RESULT.md': '# E1\n\n## 交付度量\n\nRecorded once.\n' }],
  ['postmortem-template', {
    id: 'self-postmortem',
    kind: 'required-sections',
    patterns: ['docs/postmortem/*.md'],
    exclude: ['docs/postmortem/README.md'],
    sections: [
      '## Executive summary',
      '## Summary',
      '## Impact',
      '## Timeline',
      '## Root cause',
      '## Guardrails added',
      '## Lessons',
    ],
    minBodyLines: 1,
  },
  { 'docs/postmortem/TEMPLATE.md': '# Postmortem 0001\n\n## Executive summary\n\nWhat broke.\n\n## Summary\n\nHow it broke.\n' },
  { 'docs/postmortem/TEMPLATE.md': '# Postmortem 0001\n\n## Executive summary\n\nWhat broke.\n\n## Summary\n\nHow it broke.\n\n## Impact\n\nWho felt it.\n\n## Timeline\n\nWhen.\n\n## Root cause\n\nWhy.\n\n## Guardrails added\n\nWhat prevents it.\n\n## Lessons\n\nWhat to remember.\n' }],
]

function requiredSectionProbeFailures() {
  let failed = 0
  for (const [name, check, invalidFiles, validFiles] of REQUIRED_SECTION_PROBES) {
    const invalid = withFixtures(invalidFiles, (dir) => RUNNERS['required-sections'](dir, check))
    const valid = withFixtures(validFiles, (dir) => RUNNERS['required-sections'](dir, check))
    if (invalid.length > 0 && valid.length === 0) {
      console.log(`PASS required-sections-${name}: missing section rejected; complete record accepted`)
    } else {
      console.error(`FAIL required-sections-${name}: missing section accepted or complete record rejected`)
      failed += 1
    }
  }
  return failed
}

function linkPrefixProbeFailures() {
  const check = {
    id: 'self-link-prefix',
    kind: 'forbidden-regex',
    patterns: ['*.md'],
    regex: ['docs/plan/'],
    linkPathPrefixes: ['docs/plan/'],
    allowExternalUrls: true,
  }
  const targets = [
    'docs/plan/README.md',
    'docs/./plan/README.md',
    'docs/%70lan/README.md',
    'docs/%70lan/%ZZ.md',
    'docs/other/../plan/README.md',
    'docs&#47;plan/README.md',
    'docs\\/plan/README.md',
  ]
  const forms = [
    (target) => `# A\n\nSee [the plan](${target}).\n`,
    (target) => `# A\n\nSee [the plan][p].\n\n[p]: ${target}\n`,
    (target) => `# A\n\nSee [the plan][p].\n\n[p]:${target}\n`,
    (target) => `# A\n\nSee [the plan][p].\n\n[p]:\n${target}\n`,
    (target) => `# A\n\n> [the plan][p].\n>\n> [p]: ${target}\n`,
    (target) => `# A\n\n- [the plan][p].\n\n  [p]: ${target}\n`,
    (target) => `# A\n\n\`\`\`md\n[the plan](${target})\n\`\`\`\n`,
    (target) => `# A\n\n**${target}**\n`,
    (target) => `# A\n\nsee a,${target}\n`,
    (target) => `# A\n\nhttps://github.com/x/y/blob/main/${target}\n`,
  ]
  const files = {}
  const expected = []
  targets.forEach((target, targetIndex) => {
    forms.forEach((form, formIndex) => {
      const name = `doc-${targetIndex}-${formIndex}.md`
      files[name] = form(target)
      expected.push(name)
    })
  })
  for (const [name, text] of [
    ['doc-space-parent.md', '# A\n\n[p](docs/old%20plans/../plan/README.md)\n'],
    ['doc-hash-parent.md', '# A\n\n[p](docs/old%23plans/../plan/README.md)\n'],
    ['doc-mydocs.md', '# A\n\nSee mydocs/plan/x.\n'],
  ]) {
    files[name] = text
    expected.push(name)
  }
  const caught = new Set(withFixtures(files, (dir) => checkForbiddenRegex(dir, check).map((error) => error.split(':')[0])))
  const missed = expected.filter((name) => !caught.has(name))
  const clean = withFixtures(
    {
      'AGENTS.md': '# A\n\n[data-conversation-scroll]:has(.cwi-viewer) > [data-composer-seat] { display: none }\n\nSee [the guide](docs/planning/README.md), docs/checks.md, and a docs / plan b.\n\nSee https://manual.example/docs/%70lan/overview and https://docs.example/docs/plan/overview.\n',
    },
    (dir) => checkForbiddenRegex(dir, check),
  )
  const strict = { ...check }
  delete strict.allowExternalUrls
  const strictLeak = withFixtures(
    { 'AGENTS.md': '# A\n\nSee https://manual.example/docs/plan/overview.\n' },
    (dir) => checkForbiddenRegex(dir, strict),
  )
  if (missed.length === 0 && clean.length === 0 && strictLeak.length > 0) {
    console.log('PASS forbidden-regex-link-prefix: split, decoded path fragments rejected in every container; unrelated paths and declared-only external URLs accepted')
    return 0
  }
  console.error(`FAIL forbidden-regex-link-prefix: missed ${missed.join(', ')} or rejected clean document or exempted without declaration`)
  return 1
}

function skillBodyProbeFailures() {
  const check = { id: 'self-skill-body', kind: 'skill-trigger', patterns: ['.agents/skills/*/SKILL.md'] }
  const violations = withFixtures(
    { '.agents/skills/a/SKILL.md': '---\nname: a\ndescription: Use when a skill has no body.\n---\n\n' },
    (dir) => checkSkillTrigger(dir, check),
  )
  if (violations.some((violation) => violation.includes('body is empty'))) {
    console.log('PASS skill-body: valid trigger without a body is rejected')
    return 0
  }
  console.error('FAIL skill-body: valid trigger without a body was accepted')
  return 1
}

export function selfTest() {
  const cases = [
    ['budget', { id: 'self-budget', kind: 'budget', patterns: ['AGENTS.md'], maxLines: 2 }, { 'AGENTS.md': '# Rules\nalpha\nbeta\ngamma\n' }, { 'AGENTS.md': '# Rules\nalpha\n' }],
    ['required-sections', { id: 'self-sections', kind: 'required-sections', patterns: ['doc.md'], sections: ['## Problem', ['## Alternatives considered', '## 曾考虑的替代方案']], minBodyLines: 1 }, { 'doc.md': '## Problem\nbroken\n\n## Alternatives considered\n\n## Decision\nfixed\n' }, { 'doc.md': '## Problem\nbroken\n\n## 曾考虑的替代方案\n\n**Do nothing.** It stays broken.\n' }],
    ['forbidden-regex', { id: 'self-regex', kind: 'forbidden-regex', patterns: ['*'], regex: ['BEGIN-FAKE-SECRET'] }, { 'leak.txt': 'token = BEGIN-FAKE-SECRET\n' }, { 'clean.txt': 'token = redacted\n' }],
    ['link-target', { id: 'self-link', kind: 'link-target', patterns: ['*.md'] }, { 'AGENTS.md': '# A\n\nRead [the map](docs/gone.md).\n' }, { 'AGENTS.md': '# A\n\nRead [the map](docs/here.md).\n', 'docs/here.md': '# Map\n' }],
    ['publish-manifest', { id: 'self-publish', kind: 'publish-manifest', patterns: ['docs/*.md'], manifest: 'tools/publish.json' }, { 'tools/publish.json': JSON.stringify({ public: ['docs/a.md'], internal: [] }), 'docs/a.md': '# A\n', 'docs/b.md': '# B\n' }, { 'tools/publish.json': JSON.stringify({ public: ['docs/a.md'], internal: [{ pattern: 'docs/b.md', reason: 'internal draft' }] }), 'docs/a.md': '# A\n', 'docs/b.md': '# B\n' }],
    ['skill-trigger', { id: 'self-skill', kind: 'skill-trigger', patterns: ['.agents/skills/*/SKILL.md'] }, { '.agents/skills/a/SKILL.md': '---\nname: a\ndescription: Summarizes the testing policy.\n---\n\n## When to use\nx\n' }, { '.agents/skills/a/SKILL.md': '---\nname: a\ndescription: Use when a check fails.\n---\n\n## When to use\nx\n' }],
    ['docs-layout', { id: 'self-layout', kind: 'docs-layout', patterns: ['docs/**'] }, { 'docs/M1_HANDOFF.md': '# handoff\n', 'docs/handoffs/M1_HANDOFF.md': '# handoff\n', 'docs/plan/notes.md': '# stray\n', 'docs/design/topic/topic.md': '# old pool\n', 'docs/discussion/working.md': '# working\n' }, { 'docs/plan/README.md': '# Records\n\n[M1](v0.1/handoff/M1_HANDOFF.md)\n', 'docs/plan/v0.1/PLAN.md': '# Plan\n', 'docs/plan/v0.5/contract.md': '# Contract\n\n## 契约\n\nTBD\n', 'docs/plan/v0.1/handoff/M1_HANDOFF.md': '# handoff\n', 'docs/plan/v0.2/design/README.md': '# Design\n', 'docs/plan/v0.2/design/topic/topic.md': '# Topic\n', 'docs/plan/v0.2/design/topic/assets/demo.html': '<html></html>\n' }],
    ['design-assets', { id: 'self-assets', kind: 'design-assets', patterns: ['docs/plan/v0.2/design/**/*.html'] }, { 'docs/plan/v0.2/design/topic/assets/demo.html': '<img src="missing.png">\n' }, { 'docs/plan/v0.2/design/topic/assets/demo.html': '<img src="image.png">\n', 'docs/plan/v0.2/design/topic/assets/image.png': 'fixture\n' }],
    ['index-reachable', { id: 'self-index', kind: 'index-reachable', patterns: ['README.md'], index: 'README.md', rootPatterns: ['docs/*.md'], manifest: 'tools/publish.json', requiredExclude: ['docs/README.md'] }, { 'README.md': '# Index\n\n[A](docs/a.md)\n', 'docs/a.md': '# A\n', 'docs/b.md': '# B\n', 'tools/publish.json': JSON.stringify({ public: ['docs/a.md'], internal: [] }) }, { 'README.md': '# Index\n\n[A](docs/a.md)\n[B](docs/b.md)\n', 'docs/a.md': '# A\n', 'docs/b.md': '# B\n', 'tools/publish.json': JSON.stringify({ public: ['docs/a.md'], internal: [] }) }],
    ['kind-manifest', { id: 'self-kind', kind: 'kind-manifest', patterns: ['*.md'], manifest: 'tools/kinds.json' }, { 'tools/kinds.json': JSON.stringify({ kinds: ['guide'], assignments: [{ kind: 'guide', patterns: ['a.md'] }] }), 'a.md': '# A\n', 'b.md': '# B\n' }, { 'tools/kinds.json': JSON.stringify({ kinds: ['guide'], assignments: [{ kind: 'guide', patterns: ['a.md'] }, { kind: 'guide', patterns: ['b.md'] }] }), 'a.md': '# A\n', 'b.md': '# B\n' }],
  ]
  let failed = 0
  for (const [kind, check, invalidFiles, validFiles] of cases) {
    const invalid = withFixtures(invalidFiles, (dir) => RUNNERS[kind](dir, check))
    const valid = withFixtures(validFiles, (dir) => RUNNERS[kind](dir, check))
    if (invalid.length === 0) {
      console.error(`FAIL ${kind}: invalid fixture was accepted`)
      failed += 1
    } else if (valid.length > 0) {
      console.error(`FAIL ${kind}: valid fixture was rejected: ${valid[0]}`)
      failed += 1
    } else {
      console.log(`PASS ${kind}: invalid rejected; valid accepted`)
    }
  }
  const covered = new Set(cases.map(([kind]) => kind))
  const uncovered = SUPPORTED_KINDS.filter((kind) => !covered.has(kind))
  if (uncovered.length > 0) {
    console.error(`FAIL kind-coverage: no negative control for ${uncovered.join(', ')}`)
    failed += 1
  } else {
    console.log(`PASS kind-coverage: all ${SUPPORTED_KINDS.length} kinds have a runner and a negative control`)
  }

  const empty = withFixtures({ 'unrelated.txt': 'nothing\n' }, (dir) => runChecks(dir, [{ id: 'self-empty', kind: 'budget', patterns: ['AGENTS.md'], maxLines: 10 }]))
  if (empty[0][1].length > 0) console.log('PASS empty-corpus: a check matching no file was rejected')
  else {
    console.error('FAIL empty-corpus: a check matching no file passed')
    failed += 1
  }

  failed += requiredSectionProbeFailures()

  failed += linkPrefixProbeFailures()
  failed += skillBodyProbeFailures()

  const wordCheck = { id: 'self-words', kind: 'budget', patterns: ['NOTE.md'], maxWords: 10 }
  const overWords = withFixtures({ 'NOTE.md': 'one two three four five six seven eight nine ten eleven\n' }, (dir) => RUNNERS.budget(dir, wordCheck))
  const underWords = withFixtures({ 'NOTE.md': 'one two three\n' }, (dir) => RUNNERS.budget(dir, wordCheck))
  if (overWords.length > 0 && underWords.length === 0) console.log('PASS budget-words: word ceiling fires independently')
  else {
    console.error('FAIL budget-words: word ceiling did not fire or rejected a short file')
    failed += 1
  }

  const byteCheck = { id: 'self-bytes', kind: 'budget', patterns: ['NOTE.md'], maxBytes: 10 }
  const overBytes = withFixtures({ 'NOTE.md': 'x'.repeat(20) }, (dir) => RUNNERS.budget(dir, byteCheck))
  const underBytes = withFixtures({ 'NOTE.md': 'x' }, (dir) => RUNNERS.budget(dir, byteCheck))
  if (overBytes.length > 0 && underBytes.length === 0) console.log('PASS budget-bytes: byte ceiling fires independently')
  else {
    console.error('FAIL budget-bytes: byte ceiling did not fire or rejected a short file')
    failed += 1
  }

  const publishProbes = [
    ['public-glob', { public: ['docs/*.md'], internal: [] }, { 'docs/a.md': '# A\n' }],
    ['public-missing', { public: ['docs/a.md', 'docs/gone.md'], internal: [] }, { 'docs/a.md': '# A\n' }],
    ['ambiguous', { public: ['docs/a.md'], internal: [{ pattern: 'docs/*.md', reason: 'both shapes' }] }, { 'docs/a.md': '# A\n' }],
    ['internal-no-reason', { public: ['docs/a.md'], internal: [{ pattern: 'docs/b.md' }] }, { 'docs/a.md': '# A\n', 'docs/b.md': '# B\n' }],
  ]
  for (const [name, manifest, files] of publishProbes) {
    const fixture = withFixtures({ ...files, 'tools/publish.json': JSON.stringify(manifest) }, (dir) => checkPublishManifest(dir, {
      id: `self-${name}`,
      patterns: ['docs/*.md'],
      manifest: 'tools/publish.json',
    }))
    if (fixture.length > 0) console.log(`PASS publish-${name}: rejected`)
    else {
      console.error(`FAIL publish-${name}: accepted`)
      failed += 1
    }
  }
  if (failed > 0) {
    console.error(`self-test: ${failed} failure(s)`)
    return false
  }
  console.log(`self-test ok: ${cases.length} check kinds + empty corpus + extra negative controls`)
  return true
}
