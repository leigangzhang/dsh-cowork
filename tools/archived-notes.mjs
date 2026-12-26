#!/usr/bin/env node
/**
 * Verify and append-seal the frozen Agent Note archive.
 *
 * The manifest records SHA-256 hashes for every file under `.agents/notes/archived/`.
 * Verification compares the current manifest with the current artifacts, and with a
 * git baseline when a git worktree is available: an explicit
 * `DSH_ARCHIVE_BASE_REF` wins, GitHub pull requests use `HEAD^1`, and other
 * local runs use `HEAD`. `--write` appends hashes for newly archived files only.
 * Without `.git`, verification checks the current manifest hashes and `--write`
 * fails, because there is no committed baseline to compare against.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitEnvironment } from '../scripts/lib/file-walk.mjs'
import { decodeNoteMarkdown, noteTreeErrors } from './note-errors.mjs'

const ARCHIVE_REL = '.agents/notes/archived'
const MANIFEST_REL = `${ARCHIVE_REL}/manifest.json`
const ROOT_FILES = new Set(['AGENTS.md', 'manifest.json'])
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/

/** Hash one archived artifact independently of Git object format. */
export function archiveContentHash(content) {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

/** Whether a parsed JSON value is a plain object record. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Require exactly the closed manifest fields. */
function requireManifestFields(value) {
  const fields = Object.keys(value).sort()
  if (fields.join(',') !== 'files,version') throw new Error('expected exactly the fields `version` and `files`')
}

/** Require the manifest schema version. */
function requireManifestVersion(value) {
  if (value.version !== 1) throw new Error('unsupported manifest version (expected 1)')
}

/** Whether one manifest entry value is a well-formed content hash. */
function isContentHash(hash) {
  return typeof hash === 'string' && HASH_PATTERN.test(hash)
}

/** Validate and copy the manifest `files` map. */
function parseManifestFiles(rawFiles) {
  if (!isRecord(rawFiles)) throw new Error('`files` must be an object')
  const files = {}
  for (const [path, hash] of Object.entries(rawFiles)) {
    if (!isContentHash(hash)) throw new Error(`invalid content hash for ${path}`)
    files[path] = hash
  }
  return files
}

/** Parse the archive manifest and reject fields or hashes outside its closed schema. */
export function parseArchiveManifest(content) {
  const value = JSON.parse(content)
  if (!isRecord(value)) throw new Error('expected a JSON object')
  requireManifestFields(value)
  requireManifestVersion(value)
  return { version: 1, files: parseManifestFiles(value.files) }
}

/** Render the archive manifest with deterministic path ordering. */
export function renderArchiveManifest(files) {
  return `${JSON.stringify({
    version: 1,
    files: Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right))),
  }, null, 2)}\n`
}

/** Reject changes or removals of entries sealed by a prior manifest. */
export function validateArchiveManifestExtension(baseline, current) {
  const errors = []
  for (const [path, expected] of Object.entries(baseline.files)) {
    const actual = current.files[path]
    if (actual === undefined) errors.push(`${path}: sealed manifest entry is missing`)
    else if (actual !== expected) errors.push(`${path}: sealed manifest hash changed`)
  }
  return errors
}

/** Preserve every sealed path/hash and append hashes for newly archived artifacts. */
export function extendArchiveManifest(existing, artifacts) {
  const errors = []
  const files = { ...existing.files }
  for (const [path, expected] of Object.entries(existing.files)) {
    const content = artifacts.get(path)
    if (content === undefined) errors.push(`${path}: sealed artifact is missing`)
    else if (archiveContentHash(content) !== expected) errors.push(`${path}: sealed content hash changed`)
  }
  const added = []
  for (const [path, content] of [...artifacts].sort(([left], [right]) => left.localeCompare(right))) {
    if (files[path] !== undefined) continue
    files[path] = archiveContentHash(content)
    added.push(path)
  }
  return { files, added, errors }
}

/** The baseline ref for archive comparison: explicit env, PR base, then HEAD. */
export function archiveBaseRef(env = process.env) {
  const explicit = env.DSH_ARCHIVE_BASE_REF?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  if (env.GITHUB_EVENT_NAME === 'pull_request') return 'HEAD^1'
  return 'HEAD'
}

function runGit(rootDir, args) {
  const result = spawnSync('git', ['-C', rootDir, ...args], { encoding: 'utf8', env: gitEnvironment() })
  if (result.error !== undefined) return { ok: false, error: result.error.message }
  if (result.status !== 0) return { ok: false, error: result.stderr.trim() || `git exited with status ${result.status}` }
  return { ok: true, stdout: result.stdout }
}

function canonicalPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function hasGitMetadata(rootDir) {
  try {
    lstatSync(resolve(rootDir, '.git'))
    return true
  } catch (error) {
    return /** @type {{ code?: string }} */ (error).code !== 'ENOENT'
  }
}

function gitProbeFailure(error) {
  return { available: false, errors: [`archived-notes: git probe failed: ${error}`] }
}

function worktreeProbeError(inside) {
  return inside.ok ? `unexpected worktree probe result ${JSON.stringify(inside.stdout.trim())}` : inside.error
}

function gitWorktreeState(rootDir) {
  if (!hasGitMetadata(rootDir)) return { available: false, errors: [] }
  const inside = runGit(rootDir, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout.trim() !== 'true') return gitProbeFailure(worktreeProbeError(inside))
  const top = runGit(rootDir, ['rev-parse', '--show-toplevel'])
  if (!top.ok) return gitProbeFailure(top.error)
  if (canonicalPath(top.stdout.trim()) !== canonicalPath(rootDir)) {
    return gitProbeFailure(`repository root ${top.stdout.trim()} does not match ${rootDir}`)
  }
  return { available: true, errors: [] }
}

/** Read one regular file at the archive root. */
function readArchiveRootFile(rootDir, entry, rel, archive) {
  const content = readFileSync(resolve(rootDir, rel))
  if (!ROOT_FILES.has(entry.name)) archive.errors.push(`${rel}: unexpected root file`)
  if (!entry.name.endsWith('.md')) {
    archive.entries.push({ path: rel })
    return
  }
  const decoded = decodeNoteMarkdown(rel, content)
  if ('error' in decoded) archive.errors.push(decoded.error)
  else archive.entries.push({ path: rel, text: decoded.text })
}

/** Read the regular files of one archived kind directory. */
function readArchiveKindDirectory(rootDir, entry, rel, archive) {
  for (const child of readdirSync(resolve(rootDir, rel), { withFileTypes: true })) {
    const childRel = `${rel}/${child.name}`
    if (!child.isFile()) {
      archive.errors.push(`${childRel}: archived kind directories contain regular files only`)
      continue
    }
    const content = readFileSync(resolve(rootDir, childRel))
    archive.artifacts.set(`${entry.name}/${child.name}`, content)
    if (!child.name.endsWith('.md')) {
      archive.entries.push({ path: childRel })
      continue
    }
    const decoded = decodeNoteMarkdown(childRel, content)
    if ('error' in decoded) archive.errors.push(decoded.error)
    else archive.entries.push({ path: childRel, text: decoded.text })
  }
}

/** Read one archive root entry into the shared archive state. */
function readArchiveEntry(rootDir, entry, archive) {
  const rel = `${ARCHIVE_REL}/${entry.name}`
  if (entry.isFile()) readArchiveRootFile(rootDir, entry, rel, archive)
  else if (entry.isDirectory()) readArchiveKindDirectory(rootDir, entry, rel, archive)
  else archive.errors.push(`${rel}: only regular files and kind directories are allowed`)
}

/** Read archive files, artifact buffers, and layout entries for structure checks. */
function readArchive(rootDir) {
  const archiveRoot = resolve(rootDir, ARCHIVE_REL)
  const archive = { artifacts: new Map(), entries: [], errors: [], invalid: false }
  let stats
  try {
    stats = lstatSync(archiveRoot)
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error).code === 'ENOENT') {
      archive.errors.push(`${ARCHIVE_REL}/ is missing`)
      archive.invalid = true
      return archive
    }
    throw error
  }
  if (stats.isSymbolicLink()) {
    archive.errors.push(`${ARCHIVE_REL}/ must be a real directory, not a symbolic link`)
    archive.invalid = true
    return archive
  }
  if (!stats.isDirectory()) {
    archive.errors.push(`${ARCHIVE_REL}/ must be a directory`)
    archive.invalid = true
    return archive
  }
  for (const entry of readdirSync(archiveRoot, { withFileTypes: true })) {
    readArchiveEntry(rootDir, entry, archive)
  }
  return archive
}

function readBaselineManifest(rootDir, ref) {
  const exists = runGit(rootDir, ['ls-tree', '--name-only', ref, '--', MANIFEST_REL])
  if (!exists.ok) throw new Error(exists.error)
  if (exists.stdout.trim() === '') return { version: 1, files: {} }
  const shown = runGit(rootDir, ['show', `${ref}:${MANIFEST_REL}`])
  if (!shown.ok) throw new Error(shown.error)
  return parseArchiveManifest(shown.stdout)
}

/** Run the archive verifier; returns errors and what a write would seal. */
export function verifyArchivedNotes(rootDir, env = process.env, { write = false } = {}) {
  const errors = []
  const archive = readArchive(rootDir)
  const manifestPath = resolve(rootDir, MANIFEST_REL)
  if (archive.invalid) {
    return { errors: archive.errors, added: [], artifacts: archive.artifacts, manifestPath, baselineRef: null, gitAvailable: false, written: false }
  }
  errors.push(...archive.errors, ...noteTreeErrors(archive.entries), ...requiredFileErrors(rootDir))
  const manifest = readCurrentManifest(rootDir, write, errors)
  const git = gitWorktreeState(rootDir)
  const baseline = checkBaseline(rootDir, env, manifest, git, write)
  errors.push(...baseline.errors)
  const extended = extendArchiveManifest(manifest, archive.artifacts)
  errors.push(...extended.errors, ...unsealedErrors(extended.added, write))
  const written = write && errors.length === 0 ? writeManifestIfChanged(manifestPath, extended.files) : false
  return { errors, added: extended.added, artifacts: archive.artifacts, manifestPath, baselineRef: baseline.ref, gitAvailable: git.available, written }
}

function requiredFileErrors(rootDir) {
  return existsSync(resolve(rootDir, `${ARCHIVE_REL}/AGENTS.md`)) ? [] : [`${ARCHIVE_REL}/AGENTS.md is required`]
}

function readCurrentManifest(rootDir, write, errors) {
  const manifestPath = resolve(rootDir, MANIFEST_REL)
  if (!existsSync(manifestPath)) {
    if (!write) errors.push(`${MANIFEST_REL} is required; seal new artifacts with \`node tools/archived-notes.mjs --write\``)
    return { version: 1, files: {} }
  }
  try {
    return parseArchiveManifest(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    errors.push(`${MANIFEST_REL}: ${error instanceof Error ? error.message : String(error)}`)
    return { version: 1, files: {} }
  }
}

function checkBaseline(rootDir, env, manifest, git, write) {
  const errors = [...git.errors]
  if (write && !git.available && git.errors.length === 0) errors.push('archived-notes: --write requires a git worktree')
  if (!git.available) return { errors, ref: null }
  const ref = archiveBaseRef(env)
  errors.push(...baselineComparisonErrors(rootDir, ref, manifest))
  return { errors, ref }
}

function baselineComparisonErrors(rootDir, ref, manifest) {
  try {
    return validateArchiveManifestExtension(readBaselineManifest(rootDir, ref), manifest)
  } catch (error) {
    return [`${MANIFEST_REL}: cannot read baseline ${JSON.stringify(ref)}: ${error instanceof Error ? error.message : String(error)}`]
  }
}

function unsealedErrors(added, write) {
  return write ? [] : added.map((path) => `${path}: archived artifact is not sealed in manifest.json`)
}

function writeManifestIfChanged(manifestPath, files) {
  const rendered = renderArchiveManifest(files)
  if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') === rendered) return false
  writeFileSync(manifestPath, rendered)
  return true
}

function main() {
  const args = process.argv.slice(2)
  const write = args.length === 1 && args[0] === '--write'
  if (args.length > 0 && !write) {
    console.error('archived-notes: usage: node tools/archived-notes.mjs [--write]')
    process.exit(1)
  }
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const result = verifyArchivedNotes(rootDir, process.env, { write })
  if (result.errors.length > 0) {
    console.error('archived-notes: archive rules violated:')
    for (const error of result.errors) console.error(`  ${error}`)
    process.exit(1)
  }
  if (!result.gitAvailable) console.log('archived-notes: no git worktree; baseline manifest comparison not-applicable')
  if (write) {
    console.log(`archived-notes: sealed ${result.added.length} new artifact(s); existing seals unchanged.`)
  } else {
    const kinds = new Set([...result.artifacts.keys()].map((path) => path.split('/')[0])).size
    console.log(`archived-notes: ${result.artifacts.size} frozen artifact(s) checked across ${kinds} kind(s).`)
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) main()
