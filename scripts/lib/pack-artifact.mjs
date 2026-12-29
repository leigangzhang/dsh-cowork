import { spawnSync } from 'node:child_process'
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { checkoutPathProblems } from '../build/checkout-paths.mjs'
import { sha256 } from './identity.mjs'

const PACK_TIMEOUT_MS = 300_000
const MAX_BUFFER = 64 * 1024 * 1024

function packTimeout(deadline, signal) {
  if (signal?.aborted) throw new Error('build operation cancelled')
  const remaining = Math.floor(deadline - performance.now())
  if (remaining <= 0) throw new Error('build deadline exceeded before npm pack')
  return Math.min(remaining, PACK_TIMEOUT_MS)
}

/**
 * Pack the current tree into `directory` and return the tarball name.
 *
 * @param {string} cwd Repository root.
 * @param {string} directory Pack destination, also the private npm cache.
 * @returns {string} Tarball file name.
 */
function packTarball(cwd, directory, deadline, signal) {
  const result = spawnSync('npm', [
    'pack',
    '--ignore-scripts',
    '--cache',
    join(directory, 'cache'),
    '--pack-destination',
    directory,
  ], {
    cwd,
    encoding: 'utf8',
    timeout: packTimeout(deadline, signal),
    maxBuffer: MAX_BUFFER,
  })
  packTimeout(deadline, signal)
  if (result.status !== 0) throw new Error(`npm pack failed: ${String(result.stderr).slice(-2000)}`)
  const name = result.stdout.trim().split('\n').filter(Boolean).pop()
  if (name === undefined || name !== basename(name)) throw new Error('npm pack printed no tarball name')
  return name
}

/**
 * The files `npm pack` would publish from `cwd`.
 *
 * Asking npm for its own manifest keeps this list identical to the tarball's,
 * so staging the files cannot silently add or drop a published path.
 *
 * @param {string} cwd Repository root.
 * @param {string} directory Pack destination, also the private npm cache.
 * @returns {string[]} Published paths relative to `cwd`.
 */
function publishedFiles(cwd, directory, deadline, signal) {
  const result = spawnSync('npm', [
    'pack',
    '--dry-run',
    '--json',
    '--ignore-scripts',
    '--cache',
    join(directory, 'cache'),
  ], {
    cwd,
    encoding: 'utf8',
    timeout: packTimeout(deadline, signal),
    maxBuffer: MAX_BUFFER,
  })
  packTimeout(deadline, signal)
  if (result.status !== 0) throw new Error(`npm pack --dry-run failed: ${String(result.stderr).slice(-2000)}`)
  let manifest
  try {
    manifest = JSON.parse(result.stdout)[0]
  } catch {
    throw new Error('npm pack --dry-run printed invalid JSON')
  }
  const files = Array.isArray(manifest?.files) ? manifest.files.map((file) => file.path) : []
  if (files.length === 0) throw new Error('npm pack --dry-run printed no published files')
  return files
}

/**
 * Copy the published files into `stageDir` with normalized permission bits.
 *
 * Git records only the executable bit; every other mode bit belongs to the
 * checkout's umask. npm copies the on-disk mode into each tar header, so packing
 * the checkout directly makes `artifactSha256` depend on which worktree built
 * it. Normalizing to 0644 (or 0755 when the file is executable) keeps the bit
 * git tracks and removes the worktree from the artifact identity.
 *
 * @param {string} cwd Repository root.
 * @param {string[]} files Published paths from {@link publishedFiles}.
 * @param {string} stageDir Empty directory that receives the files.
 * @returns {void}
 */
function stagePublishedFiles(cwd, files, stageDir) {
  for (const relative of files) {
    const target = resolve(stageDir, relative)
    if (target !== stageDir && !target.startsWith(stageDir + sep)) {
      throw new Error(`npm pack reported a path outside the package: ${relative}`)
    }
    const source = resolve(cwd, relative)
    if (!source.startsWith(cwd + sep) || !lstatSync(source).isFile()) throw new Error(`invalid package file ${relative}`)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    chmodSync(target, (statSync(source).mode & 0o111) === 0 ? 0o644 : 0o755)
  }
}

/**
 * Refuse a staged published file that embeds its checkout path.
 *
 * Normalizing modes keeps the directory out of tar headers, but a bundle built
 * in a checkout with a symlinked `node_modules` can still carry a resolved
 * module path in its content. That makes `artifactSha256` depend on the path;
 * fail here with the path named instead of reporting an opaque digest mismatch
 * later (KI-96).
 *
 * @param {string[]} files Published paths from {@link publishedFiles}.
 * @param {string} cwd Repository root.
 * @param {string} stageDir Staged copy of the published files.
 * @returns {void}
 */
function assertPathIndependent(files, cwd, stageDir) {
  for (const relative of files) {
    if (!relative.endsWith('.js') && !relative.endsWith('.d.ts')) continue
    const problems = checkoutPathProblems(readFileSync(join(stageDir, relative), 'utf8'), cwd)
    if (problems.length === 0) continue
    throw new Error(`packed ${relative} depends on the checkout path, so artifactSha256 cannot be reproduced elsewhere:\n${problems.join('\n')}\nrebuild with \`npm run build\`; the client build keeps symlinked node_modules lexical`)
  }
}

/**
 * Pack the current tree and return the tarball digest.
 *
 * The tarball is built from a staged copy of the published files so the digest
 * is stable across worktrees; see {@link stagePublishedFiles}.
 *
 * @param {string} cwd Repository root.
 * @returns {{ artifactSha256: string, tarball: string }} Packed artifact identity.
 */
export function packArtifact(cwd, { packageRoot = cwd, destination, deadline = Infinity, signal } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-pack-'))
  try {
    const stageDir = join(directory, 'publish')
    mkdirSync(stageDir)
    const files = publishedFiles(packageRoot, directory, deadline, signal)
    for (const required of ['lib/index.js', 'lib/client.js']) {
      if (!files.includes(required)) throw new Error(`${required} is missing from the packed artifact`)
    }
    stagePublishedFiles(packageRoot, files, stageDir)
    assertPathIndependent(files, cwd, stageDir)
    const name = packTarball(stageDir, directory, deadline, signal)
    if (destination !== undefined) copyFileSync(join(directory, name), destination, constants.COPYFILE_EXCL)
    return { artifactSha256: sha256(readFileSync(join(directory, name))), tarball: name }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
