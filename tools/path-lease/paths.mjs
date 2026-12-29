import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path'

/** Version of the path folding rules stored in the shared database meta table. */
export const FOLD_RULE_VERSION = 1

/** Version of the overlap and precedence rules stored in shared database meta. */
export const CONFLICT_RULE_VERSION = 1

/** Minimum lease TTL in minutes. */
export const MIN_TTL_MINUTES = 5

/** Default lease TTL in minutes. */
export const DEFAULT_TTL_MINUTES = 720

/** Maximum lease TTL in minutes. */
export const MAX_TTL_MINUTES = 10_080

/** Maximum tolerated clock rollback before writes are rejected. */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 60_000

/** Pattern accepted for a plan key. */
export const PLAN_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u

/** Pattern accepted for an issue identifier. */
export const ISSUE_PATTERN = /^DSHC-[1-9]\d*$/u

const CONTROL_CHARACTER = /\p{Cc}/u
const GLOB_CHARACTER = /[*?[\]{}!]/u
const DRIVE_LETTER = /^[A-Za-z]:/u
const GIT_MAX_BUFFER = 64 * 1024 * 1024

/** Error carrying a stable code, optional details, and the CLI exit code. */
export class PathLeaseError extends Error {
  constructor(code, message, details = null, exitCode = 1) {
    super(message)
    this.name = 'PathLeaseError'
    this.code = code
    this.details = details
    this.exitCode = exitCode
  }
}

/** Escape control characters so messages and JSON stay single-line and safe. */
export function sanitizeText(value) {
  return String(value).replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu,
    (character) => {
      const code = character.codePointAt(0).toString(16).padStart(4, '0')
      return `\\u${code}`
    },
  )
}

/** Reject Node versions older than 22.19, the first with node:sqlite usable here. */
export function assertNodeVersion(version = process.versions.node) {
  const [major, minor] = String(version)
    .replace(/^v/u, '')
    .split('.')
    .map(Number)
  if (major > 22 || (major === 22 && minor >= 19)) return
  throw new PathLeaseError(
    'node_version_unsupported',
    `Node 版本 ${sanitizeText(version)} 不受支持：需要 Node >=22.19`,
    null,
    2,
  )
}

/** Read the clock once and return an ISO timestamp. */
export function nowIso(clock = () => new Date()) {
  const value = clock()
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('clock returned an invalid timestamp')
  }
  return date.toISOString()
}

/** Add whole minutes to an ISO timestamp. */
export function addMinutes(timestamp, minutes) {
  return new Date(Date.parse(timestamp) + minutes * 60_000).toISOString()
}

function splitNul(text) {
  return text.split('\u0000').filter((entry) => entry !== '')
}

function gitResult(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function gitFailureDetail(result) {
  const stderr =
    typeof result.stderr === 'string'
      ? result.stderr.trim()
      : Buffer.isBuffer(result.stderr)
        ? result.stderr.toString('utf8').trim()
        : ''
  const spawnMessage =
    result.error instanceof Error ? result.error.message : ''
  return sanitizeText(stderr || spawnMessage || '无输出')
}

function gitBytes(cwd, args) {
  return spawnSync('git', ['-C', cwd, ...args], {
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function decodeGitPathBytes(buffer, label, root) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch {
    throw new PathLeaseError(
      'invalid_path_encoding',
      `${label}包含无法按 UTF-8 解码的路径；已拒绝继续`,
      { cwd: sanitizeText(root) },
      2,
    )
  }
}

function requireGitPathOutput(root, args, label) {
  const result = gitBytes(root, args)
  const failed =
    result.error !== undefined ||
    result.status !== 0 ||
    !Buffer.isBuffer(result.stdout)
  if (failed) {
    throw new PathLeaseError(
      'git_failed',
      `${label}失败（${gitFailureDetail(result)}）；已拒绝继续`,
      { cwd: sanitizeText(root) },
      2,
    )
  }
  return decodeGitPathBytes(result.stdout, `${label}输出`, root)
}

function gitOrRootError(cwd, args) {
  const result = gitResult(cwd, args)
  const failed =
    result.error !== undefined ||
    result.status !== 0 ||
    typeof result.stdout !== 'string'
  if (failed) {
    throw new PathLeaseError(
      'repo_root_unresolved',
      `无法定位仓库：git ${args[0]} 失败（${gitFailureDetail(result)}）`,
      { cwd: sanitizeText(cwd) },
      2,
    )
  }
  return result.stdout
}

function requireRepositoryOutput(root, args, label) {
  const result = gitResult(root, args)
  const failed =
    result.error !== undefined ||
    result.status !== 0 ||
    typeof result.stdout !== 'string'
  if (failed) {
    throw new PathLeaseError(
      'git_failed',
      `${label}失败（${gitFailureDetail(result)}）；已拒绝继续`,
      { cwd: sanitizeText(root) },
      2,
    )
  }
  return result.stdout
}

function stripLineEnding(text) {
  return text.replace(/\r?\n$/u, '')
}

function isBareRepository(cwd) {
  const bare = gitResult(cwd, ['rev-parse', '--is-bare-repository'])
  const valid =
    bare.error === undefined &&
    bare.status === 0 &&
    typeof bare.stdout === 'string' &&
    /^(?:true|false)\n?$/u.test(bare.stdout)
  if (!valid) {
    throw new PathLeaseError(
      'repo_root_unresolved',
      `无法定位主检出：${sanitizeText(cwd)} 不是 git 仓库或 git 命令失败`,
      null,
      2,
    )
  }
  return bare.stdout.startsWith('true')
}

function mainCheckoutLocation(cwd) {
  const raw = gitOrRootError(cwd, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ])
  const location = stripLineEnding(raw)
  if (location === '' || /[\r\n]/u.test(location)) {
    throw new PathLeaseError(
      'repo_root_unresolved',
      '无法定位主检出：git 返回了异常路径',
      null,
      2,
    )
  }
  return isAbsolute(location) ? location : resolve(cwd, location)
}

function usableDirectory(absolute) {
  try {
    const root = realpathSync(absolute)
    if (!statSync(root).isDirectory()) {
      throw new Error('not a directory')
    }
    return root
  } catch {
    throw new PathLeaseError(
      'repo_root_unresolved',
      `无法定位主检出：目录不可用（${sanitizeText(absolute)}）`,
      null,
      2,
    )
  }
}

/** Resolve the main checkout root, rejecting bare repositories and bad paths. */
export function resolveMainCheckoutRoot(cwd) {
  if (isBareRepository(cwd)) {
    throw new PathLeaseError(
      'repo_root_unresolved',
      '无法定位主检出：当前是裸仓库，没有工作树',
      null,
      2,
    )
  }
  const root = usableDirectory(mainCheckoutLocation(cwd))
  return basename(root) === '.git' ? dirname(root) : root
}

/** Resolve the current worktree root with git rev-parse. */
export function resolveWorktreeRoot(cwd) {
  const output = gitOrRootError(cwd, ['rev-parse', '--show-toplevel'])
  const location = stripLineEnding(output)
  if (
    location === '' ||
    location.includes('\n') ||
    location.includes('\r')
  ) {
    throw new PathLeaseError(
      'repo_root_unresolved',
      '无法定位当前 worktree 根：git 返回了异常路径',
      null,
      2,
    )
  }
  try {
    return realpathSync(location)
  } catch {
    throw new PathLeaseError(
      'repo_root_unresolved',
      `无法定位当前 worktree 根：目录不可用（${sanitizeText(location)}）`,
      null,
      2,
    )
  }
}

/** Fold NFC case and German sharp-s to one conflict comparison key. */
export function foldPath(text) {
  return text
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .normalize('NFC')
}

function syntaxProblem(entry) {
  if (typeof entry !== 'string') return '路径必须是字符串'
  if (entry === '') return '路径不能为空'
  if (entry.trim() !== entry) return '路径首尾不能有空白'
  if (CONTROL_CHARACTER.test(entry)) return '路径不能包含控制字符'
  if (entry.includes('\\')) return '路径不能包含反斜杠'
  if (entry.startsWith('/')) return '路径必须是仓库相对路径'
  if (DRIVE_LETTER.test(entry)) return '路径不能以盘符开头'
  return null
}

function pathBodyProblem(entry) {
  const directory = entry.endsWith('/**') || entry.endsWith('/')
  const body = directory ? entry.replace(/(?:\/\*\*|\/)$/u, '') : entry
  if (GLOB_CHARACTER.test(body)) return '不支持 glob 路径'
  if (body === '') return '路径不能是仓库根目录'
  if (body.includes('//')) return '路径不能包含连续斜杠'
  if (
    body
      .split('/')
      .some((segment) => segment === '.' || segment === '..' || segment === '')
  ) {
    return '路径不能包含 . 或 .. 段'
  }
  return null
}

function parseEntry(entry) {
  const problem = syntaxProblem(entry) ?? pathBodyProblem(entry)
  if (problem !== null) {
    throw new PathLeaseError(
      'invalid_path',
      `路径无效 ${sanitizeText(entry)}：${problem}`,
      null,
      2,
    )
  }
  const directory = entry.endsWith('/**') || entry.endsWith('/')
  const body = directory ? entry.replace(/(?:\/\*\*|\/)$/u, '') : entry
  return {
    pathKey: foldPath(body),
    display: `${body.normalize('NFC')}${directory ? '/' : ''}`,
    kind: directory ? 'dir' : 'file',
  }
}

function isLeaseKind(value) {
  return value === 'file' || value === 'dir'
}

function isLeasePath(leasePath) {
  if (leasePath === null || typeof leasePath !== 'object') return false
  return (
    typeof leasePath.pathKey === 'string' &&
    leasePath.pathKey !== '' &&
    typeof leasePath.display === 'string' &&
    isLeaseKind(leasePath.kind)
  )
}

function leaseDisplayPath(leasePath) {
  if (!isLeasePath(leasePath)) {
    throw new PathLeaseError(
      'invalid_path',
      '租约路径记录无效：需要 pathKey、display 和 kind',
      null,
      2,
    )
  }
  const displayPath = leasePath.display.replace(/\/$/u, '')
  if (displayPath === '') {
    throw new PathLeaseError(
      'invalid_path',
      '租约路径记录无效：display 不能为空',
      null,
      2,
    )
  }
  return displayPath
}

/** Parse one request path without checking the filesystem. */
export function parseRequestPath(entry) {
  return parseEntry(entry)
}

function lstatOrNull(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return null
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new PathLeaseError(
      'path_scan_failed',
      `无法检查路径 ${sanitizeText(path)}：${sanitizeText(detail)}；已拒绝继续`,
      { path: sanitizeText(path) },
      2,
    )
  }
}

function prefixStats(root, segments) {
  const stats = []
  let current = root
  for (const segment of segments) {
    current = join(current, segment)
    const entry = lstatOrNull(current)
    stats.push(entry)
    if (!entry?.isDirectory()) break
  }
  return stats
}

// Old leases store NFC only. Resolve each segment independently because a
// worktree can mix normalization forms even within one path.
function diskSpelling(root, literalPath) {
  if (literalPath.normalize('NFD') === literalPath.normalize('NFC')) return literalPath
  const segments = literalPath.split('/')
  let parent = root
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment.normalize('NFD') !== segment.normalize('NFC')) {
      const normalized = segment.normalize('NFC')
      const matches = readdirSync(parent).filter((name) => name.normalize('NFC') === normalized)
      if (matches.length > 1) {
        const link = matches.find((name) => lstatOrNull(join(parent, name))?.isSymbolicLink())
        if (link !== undefined) return [...segments.slice(0, index), link].join('/')
        throw new PathLeaseError('invalid_path', `路径拼写有歧义：${sanitizeText(literalPath)}`, null, 2)
      }
      segments[index] = matches[0] ?? segment
    }
    parent = join(parent, segments[index])
    if (!lstatOrNull(parent)?.isDirectory()) break
  }
  return segments.join('/')
}

/** Return the first symlink prefix of a repo path, or null when none exists. */
export function detectSymlinkPrefix(root, repoPath) {
  const segments = repoPath.split('/')
  const stats = prefixStats(root, segments)
  for (let index = 0; index < stats.length; index += 1) {
    const entry = stats[index]
    if (entry === null) return null
    if (entry.isSymbolicLink()) return segments.slice(0, index + 1).join('/')
    if (index < segments.length - 1 && !entry.isDirectory()) return null
  }
  return null
}

function walkForSymlink(root, directory, found) {
  let entries
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new PathLeaseError(
      'symlink_scan_failed',
      `无法扫描目录 ${sanitizeText(directory)} 的软链接：${sanitizeText(detail)}；已拒绝申请`,
      { directory: sanitizeText(directory) },
      2,
    )
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue
    const relativePath = `${directory}/${entry.name}`
    const stats = lstatOrNull(join(root, relativePath))
    if (stats === null) continue
    if (stats.isSymbolicLink()) {
      found.push(relativePath)
    } else if (stats.isDirectory()) {
      walkForSymlink(root, relativePath, found)
    }
  }
}

function pathKeyWithinDirectory(pathKey, directoryKey) {
  return (
    pathKey === directoryKey || pathKey.startsWith(`${directoryKey}/`)
  )
}

function trackedSymlinksUnder(root, literalPath) {
  const output = requireGitPathOutput(
    root,
    ['ls-files', '-s', '-z'],
    '列出已跟踪文件',
  )
  const directoryKey = foldPath(literalPath)
  return splitNul(output)
    .filter((line) => line.startsWith('120000 '))
    .map((line) => line.slice(line.indexOf('\t') + 1))
    .filter((path) =>
      pathKeyWithinDirectory(foldPath(path), directoryKey),
    )
}

function checkDirectorySymlinks(root, literalPath) {
  const tracked = trackedSymlinksUnder(root, literalPath)
  const local = []
  if (lstatOrNull(join(root, literalPath))?.isDirectory()) {
    walkForSymlink(root, literalPath, local)
  }
  const offending = [...new Set([...tracked, ...local])].sort()
  if (offending.length === 0) return
  const names = offending.map(sanitizeText).join('、')
  throw new PathLeaseError(
    'symlink_in_directory',
    `目录 ${sanitizeText(literalPath)}/ 内包含软链接：${names}；` +
      '请收窄到具体文件再申请',
    { symlinks: offending },
    2,
  )
}

function checkFinalKind(parsed, literalPath, stats) {
  if (parsed.kind === 'file' && stats.isDirectory()) {
    throw new PathLeaseError(
      'path_kind_mismatch',
      `${literalPath} 是目录，请写成 ${literalPath}/`,
      { kind: 'dir' },
      2,
    )
  }
  if (parsed.kind === 'dir' && !stats.isDirectory()) {
    throw new PathLeaseError(
      'path_kind_mismatch',
      `${literalPath}/ 目前是文件，请去掉结尾斜杠写成 ${literalPath}`,
      { kind: 'file' },
      2,
    )
  }
}

/** Check one parsed path on disk for kind, symlink prefixes, and directory symlinks. */
export function checkPathOnDisk(root, parsed) {
  const literalPath = leaseDisplayPath(parsed)
  const segments = literalPath.split('/')
  const stats = prefixStats(root, segments)
  for (let index = 0; index < stats.length; index += 1) {
    const entry = stats[index]
    if (entry === null) break
    if (entry.isSymbolicLink()) {
      throw new PathLeaseError(
        'symlink_in_path',
        `路径前缀 ${sanitizeText(segments.slice(0, index + 1).join('/'))} 是软链接，拒绝申请`,
        null,
        2,
      )
    }
    if (index < segments.length - 1 && !entry.isDirectory()) {
      throw new PathLeaseError(
        'invalid_path',
        `路径前缀 ${sanitizeText(segments.slice(0, index + 1).join('/'))} 不是目录`,
        null,
        2,
      )
    }
    if (index === segments.length - 1) checkFinalKind(parsed, literalPath, entry)
  }
  if (parsed.kind === 'dir') {
    checkDirectorySymlinks(root, literalPath)
  }
  return parsed
}

/** Parse and disk-check a non-empty request path list, deduplicating folded keys. */
export function parseRequestPaths(root, paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new PathLeaseError('invalid_path', '至少需要一条 --paths 路径', null, 2)
  }
  const byKey = new Map()
  for (const raw of paths) {
    const parsed = parseEntry(raw)
    // The filesystem may distinguish the requested spelling from the stored NFC name.
    const original = raw.replace(/\/\*\*$/u, '/')
    checkPathOnDisk(root, { ...parsed, display: original })
    const literalPath = leaseDisplayPath(parsed)
    const diskPath = diskSpelling(root, literalPath)
    const display = parsed.kind === 'dir' ? `${diskPath}/` : diskPath
    if (display !== original) checkPathOnDisk(root, { ...parsed, display })
    const previous = byKey.get(parsed.pathKey)
    if (previous !== undefined && previous.kind !== parsed.kind) {
      throw new PathLeaseError(
        'invalid_path',
        `同一路径不能同时声明为文件和目录：${sanitizeText(raw)}`,
        null,
        2,
      )
    }
    byKey.set(parsed.pathKey, parsed)
  }
  return [...byKey.values()].sort((left, right) => {
    if (left.pathKey < right.pathKey) return -1
    if (left.pathKey > right.pathKey) return 1
    return 0
  })
}

/** True when two folded keys are equal or one is a directory prefix of the other. */
export function segmentPrefixConflict(left, right) {
  if (left === right) return true
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

/** True when any path pair in the two lists conflicts. */
export function pathsConflict(leftPaths, rightPaths) {
  for (const left of leftPaths) {
    for (const right of rightPaths) {
      if (segmentPrefixConflict(left.pathKey, right.pathKey)) return true
    }
  }
  return false
}

function coverageKey(leasePath) {
  return leaseDisplayPath(leasePath).normalize('NFC')
}

function pathCoversKey(kind, leaseKey, changedKey) {
  if (kind === 'file') return leaseKey === changedKey
  return changedKey === leaseKey || changedKey.startsWith(`${leaseKey}/`)
}

/** True when one lease path covers a changed path for one-way check coverage. */
export function pathCoveredByLease(leasePath, changedPath) {
  const changedKey = posix.normalize(changedPath).normalize('NFC')
  const leaseKey = coverageKey(leasePath)
  return pathCoversKey(leasePath.kind, leaseKey, changedKey)
}

/** Return uncovered changes annotated with spelling mismatch or outside lease. */
export function uncoveredChangeDetails(leasePaths, changedPaths) {
  const leases = leasePaths.map((leasePath) => {
    const displayPath = leaseDisplayPath(leasePath)
    return {
      kind: leasePath.kind,
      key: displayPath.normalize('NFC'),
      foldedKey: foldPath(displayPath),
    }
  })
  const details = []
  for (const path of changedPaths) {
    const normalized = posix.normalize(path).normalize('NFC')
    if (leases.some((lease) => pathCoversKey(lease.kind, lease.key, normalized))) {
      continue
    }
    const folded = foldPath(normalized)
    const foldedCovered = leases.some((lease) =>
      pathCoversKey(lease.kind, lease.foldedKey, folded),
    )
    details.push({
      path,
      reason: foldedCovered ? 'spelling_mismatch' : 'outside',
    })
  }
  return details
}

/** Return changed paths not covered by any lease path. */
export function uncoveredChanges(leasePaths, changedPaths) {
  return uncoveredChangeDetails(leasePaths, changedPaths).map(
    (entry) => entry.path,
  )
}

function parseRawDiffModes(raw) {
  const tokens = splitNul(raw)
  const symlinks = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token.startsWith(':')) continue
    const fields = token.slice(1).split(' ')
    const path = tokens[index + 1]
    if (
      path !== undefined &&
      (fields[0] === '120000' || fields[1] === '120000')
    ) {
      symlinks.push(path)
    }
    if (path !== undefined) index += 1
  }
  return symlinks
}

function parseTreeModes(text) {
  const modes = new Map()
  for (const entry of splitNul(text)) {
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    modes.set(entry.slice(tab + 1), entry.slice(0, 6))
  }
  return modes
}

function readDiffNameOnly(root, base) {
  const diff = gitBytes(root, [
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    `${base}...HEAD`,
  ])
  const diffFailed =
    diff.error !== undefined ||
    diff.status !== 0 ||
    !Buffer.isBuffer(diff.stdout)
  if (diffFailed) {
    throw new PathLeaseError(
      'invalid_base',
      `无法比较 base ${sanitizeText(base)}：${gitFailureDetail(diff)}`,
      null,
      2,
    )
  }
  return decodeGitPathBytes(diff.stdout, '比较 base 的变更', root)
}

function readGitChanges(root, base) {
  const diff = readDiffNameOnly(root, base)
  const changed = splitNul(diff)
  const raw = requireGitPathOutput(
    root,
    ['diff', '--raw', '-z', '--no-renames', `${base}...HEAD`],
    '读取 git 变更（diff --raw）',
  )
  const tree = requireGitPathOutput(
    root,
    ['ls-tree', '-r', '-z', 'HEAD'],
    '读取 HEAD 目录树',
  )
  const status = requireGitPathOutput(
    root,
    [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--no-renames',
    ],
    '读取工作区状态',
  )
  const uncommittedChanges = splitNul(status)
    .map((entry) => entry.slice(3))
    .filter((entry) => entry !== '')
  return {
    changed,
    changedSymlinks: parseRawDiffModes(raw),
    treeModes: parseTreeModes(tree),
    uncommittedChanges,
  }
}

/** Read committed base...HEAD changes, tree modes, and uncommitted status. */
export function readChangesForCheck(root, base) {
  return readGitChanges(root, base)
}

function changedSymlinkFindings(root, changes) {
  const findings = new Set(changes.changedSymlinks)
  for (const path of changes.changed) {
    const key = foldPath(path)
    for (const [treePath, mode] of changes.treeModes) {
      if (mode === '120000' && foldPath(treePath) === key) {
        findings.add(treePath)
      }
    }
    const prefix = detectSymlinkPrefix(root, path)
    if (prefix !== null) findings.add(prefix)
  }
  return findings
}

function treeSymlinkFindings(leasePath, changes) {
  const leaseKey = foldPath(leaseDisplayPath(leasePath))
  const findings = []
  for (const [path, mode] of changes.treeModes) {
    if (mode !== '120000') continue
    const pathKey = foldPath(path)
    const matches =
      leasePath.kind === 'dir'
        ? pathKeyWithinDirectory(pathKey, leaseKey)
        : pathKey === leaseKey
    if (matches) findings.push(path)
  }
  return findings
}

function leaseDirectorySymlinks(root, leasePath, changes, literalPath) {
  const findings = treeSymlinkFindings(leasePath, changes)
  const symlinkPrefix = detectSymlinkPrefix(root, literalPath)
  if (symlinkPrefix !== null) findings.push(symlinkPrefix)
  if (symlinkPrefix === null) {
    const local = []
    if (lstatOrNull(join(root, literalPath))?.isDirectory()) {
      walkForSymlink(root, literalPath, local)
    }
    findings.push(...local)
  }
  return findings
}

function symlinkFindingsForChanges(root, leasePaths, changes) {
  const findings = changedSymlinkFindings(root, changes)
  for (const leasePath of leasePaths) {
    const literalPath = diskSpelling(root, leaseDisplayPath(leasePath))
    if (leasePath.kind !== 'dir') {
      const prefix = detectSymlinkPrefix(
        root,
        literalPath,
      )
      if (prefix !== null) findings.add(prefix)
      for (const path of treeSymlinkFindings(leasePath, changes)) {
        findings.add(path)
      }
      continue
    }
    for (const path of leaseDirectorySymlinks(
      root,
      leasePath,
      changes,
      literalPath,
    )) {
      findings.add(path)
    }
  }
  return [...findings].sort()
}

/** Return symlink findings among changed paths and inside leased directories. */
export function checkSymlinkFindings(root, leasePaths, changes) {
  return symlinkFindingsForChanges(root, leasePaths, changes)
}

/** Validate a base reference before git diff commands use it. */
export function assertBaseRef(root, base) {
  const invalid =
    typeof base !== 'string' ||
    base === '' ||
    CONTROL_CHARACTER.test(base) ||
    base.startsWith('-')
  if (invalid) {
    throw new PathLeaseError('invalid_base', '--base 需要一个有效的 git 引用', null, 2)
  }
  const result = gitResult(root, ['rev-parse', '--verify', `${base}^{commit}`])
  const failed =
    result.error !== undefined ||
    result.status !== 0 ||
    typeof result.stdout !== 'string'
  if (failed) {
    throw new PathLeaseError(
      'invalid_base',
      `--base ${sanitizeText(base)} 不是有效的提交`,
      null,
      2,
    )
  }
  return stripLineEnding(result.stdout)
}
