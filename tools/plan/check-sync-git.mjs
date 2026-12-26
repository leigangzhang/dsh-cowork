/**
 * Git fact reader for sync PR rules 26-27, their review hints, and the local
 * PR merge base. Pure rule evaluation lives in `check-sync.mjs`; this module
 * only reads history, trees, and `git merge-tree --write-tree` output.
 */
import { spawnSync } from 'node:child_process'
import { boundedQuote } from './format.mjs'

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const LOSSY_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })
const MAX_BUFFER = 64 * 1024 * 1024

function git(root, args, { buffer = false, allowStatus = [0] } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: MAX_BUFFER,
  })
  if (result.error !== undefined) throw new Error(`git ${args.join(' ')}: ${result.error.message}`)
  if (!allowStatus.includes(result.status)) {
    const raw = buffer ? Buffer.from(result.stderr ?? []).toString('utf8') : result.stderr
    throw new Error(`git ${args.join(' ')}: ${String(raw).trim()}`)
  }
  return result
}

function nulTokens(buffer) {
  const tokens = []
  let rest = Buffer.from(buffer)
  while (rest.length > 0) {
    const at = rest.indexOf(0)
    if (at === -1) {
      tokens.push(rest)
      break
    }
    tokens.push(rest.subarray(0, at))
    rest = rest.subarray(at + 1)
  }
  return tokens
}

function pathEntry(bytes) {
  try {
    const text = STRICT_UTF8.decode(bytes)
    return { key: `s:${text}`, display: text }
  } catch {
    const hex = bytes.toString('hex')
    return { key: hex, display: `${LOSSY_UTF8.decode(bytes)}（无效 UTF-8：0x${hex}）` }
  }
}

function lsTreeEntry(root, commit, path) {
  const line = String(git(root, ['ls-tree', commit, '--', path]).stdout).trimEnd()
  if (line === '') return null
  const [meta, entryPath] = line.split('\t')
  if (entryPath !== path) return null
  const [mode, type, oid] = meta.split(' ')
  return { mode, type, oid }
}

function listPlanEntries(root, commit) {
  const raw = git(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', '.plan'], { buffer: true }).stdout
  const entries = new Map()
  for (const record of nulTokens(Buffer.from(raw))) {
    if (record.length === 0) continue
    const tab = record.indexOf(0x09)
    if (tab === -1) continue
    const [mode, type, oid] = record.subarray(0, tab).toString('utf8').split(' ')
    const pathBytes = record.subarray(tab + 1)
    // Key by raw path bytes (hex) so lossy decoding cannot merge two distinct paths.
    entries.set(pathBytes.toString('hex'), { mode, type, oid, display: pathEntry(pathBytes).display })
  }
  return entries
}

function changedPaths(root, fromSha, toSha) {
  const raw = git(root, [
    'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', fromSha, toSha,
  ], { buffer: true }).stdout
  return nulTokens(Buffer.from(raw)).filter((bytes) => bytes.length > 0).map(pathEntry)
}

function commitParents(root, sha) {
  return String(git(root, ['rev-list', '--parents', '-n', '1', sha]).stdout).trim().split(' ').slice(1)
}

function remoteMainExists(root) {
  const result = git(root, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], { allowStatus: [0, 128] })
  return result.status === 0 && String(result.stdout).trim() !== ''
}

function mergeBasesOf(root, commit, mainRef) {
  const result = git(root, ['merge-base', '--all', commit, mainRef], { allowStatus: [0, 1] })
  if (result.status === 1) return []
  return String(result.stdout).split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

function isAncestorCommit(root, ancestor, descendant) {
  const result = git(root, ['merge-base', '--is-ancestor', ancestor, descendant], { allowStatus: [0, 1] })
  return result.status === 0
}

/**
 * Resolve the unique merge base for a local PR comparison.
 *
 * @param {string} root Repository root.
 * @param {string} baseSha Resolved base commit SHA.
 * @param {string} headSha Resolved head commit SHA.
 * @returns {string} The single merge-base commit SHA.
 */
export function localMergeBase(root, baseSha, headSha) {
  const bases = mergeBasesOf(root, baseSha, headSha)
  if (bases.length === 0) {
    throw new Error(`本地 PR 比较找不到 base（${baseSha}）与 head（${headSha}）的合并基；先 fetch 完整历史再重试`)
  }
  if (bases.length > 1) {
    throw new Error(`本地 PR 比较的 base 与 head 有多个合并基（${boundedQuote(bases.join('、'))}）；先整理分支历史，只保留一个合并基再重试`)
  }
  return bases[0]
}

function parseMergeTreeOutput(raw) {
  const tokens = nulTokens(raw)
  if (tokens.length === 0) throw new Error('git merge-tree 没有输出')
  const treeOid = tokens[0].toString('utf8').trim()
  if (!/^[0-9a-f]{40,64}$/u.test(treeOid)) throw new Error(`git merge-tree 输出无法识别：${boundedQuote(treeOid)}`)
  const conflicts = []
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index].length === 0) break
    conflicts.push(pathEntry(tokens[index]))
  }
  return { treeOid, conflicts }
}

function readMergeTree(root, baseSha, mergeBaseSha) {
  const result = git(root, [
    'merge-tree', '--write-tree', '--name-only', '-z', baseSha, mergeBaseSha,
  ], { buffer: true, allowStatus: [0, 1] })
  return {
    status: result.status,
    ...parseMergeTreeOutput(Buffer.from(result.stdout ?? [])),
  }
}

function classifySyncChanges(root, mergeTree, headSha) {
  const { status, treeOid, conflicts } = mergeTree
  const conflictKeys = new Set(conflicts.map((entry) => entry.key))
  const treeDiff = changedPaths(root, treeOid, headSha)
  return {
    conflicts: conflicts.map((entry) => entry.display),
    manual: treeDiff.filter((entry) => !conflictKeys.has(entry.key)).map((entry) => entry.display),
    identical: status === 0 && treeDiff.length === 0,
  }
}

function computeSyncHints(root, baseSha, mergeBaseSha, headSha) {
  try {
    const mergeTree = readMergeTree(root, baseSha, mergeBaseSha)
    return classifySyncChanges(root, mergeTree, headSha)
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Read the sync PR git facts: P, C, origin/main, merge bases, tree entries,
 * and the auto-merge hint comparison.
 *
 * @param {{root: string, key: string, baseSha: string, headSha: string}} input
 * @returns {object} Facts consumed by `evaluateSyncRules`.
 */
export function readSyncFacts({ root, key, baseSha, headSha, local = false }) {
  if (String(git(root, ['rev-parse', '--is-shallow-repository']).stdout).trim() === 'true') {
    return { problem: { code: 'shallow_clone' } }
  }
  if (!remoteMainExists(root)) return { problem: { code: 'missing_origin_main' } }
  const parents = commitParents(root, headSha)
  const syncHead = !local && parents.length >= 2 && parents[0] === baseSha ? parents[1] : headSha
  const mergeBases = mergeBasesOf(root, syncHead, 'refs/remotes/origin/main')
  const snapshotPath = `.plan/${key}.lock.json`
  const baseSnapshotEntry = lsTreeEntry(root, baseSha, snapshotPath)
  const headSnapshotEntry = lsTreeEntry(root, headSha, snapshotPath)
  const headPlanEntries = listPlanEntries(root, headSha)
  let mergeBasePlanEntries = null
  let mergeBaseAncestorOfBase = false
  let hints
  if (mergeBases.length === 1) {
    mergeBaseAncestorOfBase = isAncestorCommit(root, mergeBases[0], baseSha)
    mergeBasePlanEntries = listPlanEntries(root, mergeBases[0])
    hints = computeSyncHints(root, baseSha, mergeBases[0], headSha)
  } else {
    hints = { error: mergeBases.length === 0 ? 'C 与 main 找不到合并基' : 'C 与 main 有多个合并基' }
  }
  return {
    mergeBases,
    mergeBaseAncestorOfBase,
    baseSnapshotEntry,
    headSnapshotEntry,
    headPlanEntries,
    mergeBasePlanEntries,
    hints,
  }
}
