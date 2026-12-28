/**
 * Local-only Finish writer for `.plan/<KEY>.lock.json`.
 *
 * It never talks to ItsaPlan and never runs git add/commit/push. All checks run
 * before a preview or write; any failure lists every problem and exits 1.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson, finishChecksum, validateSnapshot } from '../plan/snapshot.mjs'
import { decodeSnapshotBytes } from '../plan/decode.mjs'
import { boundedQuote, cappedList } from '../plan/format.mjs'
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, formatIssue, issueView } from '../plan/cli-write.mjs'
import {
  attachReferenceFacts,
  cleanedGitEnv as gitEnv,
  evaluatePlanCheck,
  matchTargetTask,
  packageJsonVersionChanged,
  parseBranch,
  pathEntryFromBytes,
  snapshotDifferences,
} from '../plan/check.mjs'
import { hasHotFileChanges, readHotFileFacts } from '../plan/check-hot-files.mjs'
import {
  SnapshotChangedError,
  SnapshotPathError,
  assertSnapshotUnchanged,
  loadExistingSnapshot,
  writeSnapshotAtomicWith,
} from './export.mjs'

const GIT_MAX_BUFFER = 32 * 1024 * 1024
const SNAPSHOT_REF_PREFIX = 'refs/remotes/origin/plan/'
const LISTED = 5
const SHA_RE = /^[0-9a-f]{40}$/u

function snapshotRel(key) {
  return `.plan/${key}.lock.json`
}

function fail(issues, code, message, path = '$') {
  issues.push({ severity: 'error', code, path, message })
}

function stripOneNewline(text) {
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

function errorMessage(result, fallback) {
  return boundedQuote(stripOneNewline(result.stderr ?? '') || fallback)
}

function gitArgs(root, args) {
  return ['-C', root, ...args]
}

function gitText(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'utf8', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, text: '', stderr: result.error.message }
  return { ok: result.status === 0, text: stripOneNewline(result.stdout ?? ''), stderr: stripOneNewline(result.stderr ?? '') }
}

function gitBytes(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'buffer', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, bytes: null, stderr: result.error.message }
  return { ok: result.status === 0, bytes: result.stdout, stderr: stripOneNewline(result.stderr?.toString('utf8') ?? '') }
}

function splitNul(bytes) {
  const parts = []
  let start = 0
  for (let index = 0; index <= bytes.length; index += 1) {
    if (index === bytes.length || bytes[index] === 0) {
      if (index > start) parts.push(bytes.subarray(start, index))
      start = index + 1
    }
  }
  return parts
}

function flagReason(tag) {
  if (tag === 'S') return 'skip-worktree'
  if (tag === 's') return 'assume-unchanged、skip-worktree'
  if (tag >= 'a' && tag <= 'z') return 'assume-unchanged'
  return null
}

function parseStatusHeader(line) {
  if (line.startsWith('# branch.oid ')) {
    const value = line.slice('# branch.oid '.length)
    return { field: 'oid', value: value === '(initial)' ? null : value }
  }
  if (line.startsWith('# branch.head ')) {
    const value = line.slice('# branch.head '.length)
    return { field: 'head', value: value === '(detached)' || value === '(initial)' ? null : value }
  }
  return null
}

function captureStatus(root, env) {
  const result = gitBytes(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], env)
  if (!result.ok) {
    return { ok: false, error: result.stderr || 'git status 查询失败', branch: null, headSha: null, entries: [] }
  }
  let branch = null
  let headSha = null
  const entries = []
  for (const field of splitNul(result.bytes)) {
    if (field[0] !== 0x23) {
      entries.push(Buffer.from(field))
      continue
    }
    const header = parseStatusHeader(field.toString('utf8'))
    if (header?.field === 'oid') headSha = header.value
    else if (header?.field === 'head') branch = header.value
  }
  return { ok: true, branch, headSha, entries }
}

function captureRefs(root, env) {
  const result = gitText(root, ['for-each-ref', '--format=%(refname) %(objectname)', SNAPSHOT_REF_PREFIX], env)
  if (!result.ok) return { ok: false, error: result.stderr || 'git for-each-ref 查询失败', refs: [] }
  const refs = []
  for (const line of result.text.split('\n')) {
    if (line === '') continue
    const split = line.indexOf(' ')
    if (split === -1) continue
    refs.push({ name: line.slice(0, split), sha: line.slice(split + 1) })
  }
  return { ok: true, refs }
}

function captureMergeBase(root, planSha, headSha, env) {
  if (planSha === null || headSha === null || !SHA_RE.test(planSha) || !SHA_RE.test(headSha)) {
    return { ok: false, sha: null, error: '缺少可用的 Plan 引用或 HEAD' }
  }
  const result = gitText(root, ['merge-base', planSha, headSha], env)
  if (!result.ok || !SHA_RE.test(result.text)) {
    return { ok: false, sha: null, error: result.stderr || '无法计算合并基' }
  }
  return { ok: true, sha: result.text }
}

function captureIndex(root, key, env) {
  const snapshotPath = Buffer.from(snapshotRel(key), 'utf8')
  const result = gitBytes(root, ['ls-files', '-v', '-z'], env)
  if (!result.ok) {
    return { ok: false, error: result.stderr || 'git ls-files 查询失败', flagged: [], snapshotTracked: false }
  }
  const flagged = []
  let snapshotTracked = false
  for (const entry of splitNul(result.bytes)) {
    if (entry.length < 3 || entry[1] !== 0x20) continue
    const path = entry.subarray(2)
    if (path.equals(snapshotPath)) snapshotTracked = true
    const reason = flagReason(String.fromCharCode(entry[0]))
    if (reason !== null) flagged.push(`${path.toString('utf8')}（${reason}）`)
  }
  return { ok: true, flagged, snapshotTracked }
}

function captureSparse(root, env) {
  const result = gitText(root, ['config', '--bool', '--get', 'core.sparseCheckout'], env)
  return { ok: result.ok, value: result.ok ? result.text : null, error: result.ok ? '' : result.stderr }
}

function captureSnapshot(root, key) {
  try {
    return { pathError: null, existing: loadExistingSnapshot(root, key) }
  } catch (error) {
    if (!(error instanceof SnapshotPathError)) throw error
    return { pathError: error.message, existing: null }
  }
}

function captureHeadShow(root, key, headSha, env) {
  if (headSha === null || !SHA_RE.test(headSha)) {
    return { ok: false, bytes: null, error: 'HEAD 不可用' }
  }
  return gitBytes(root, ['show', `${headSha}:${snapshotRel(key)}`], env)
}

function parseTreeEntry(field) {
  const tab = field.indexOf(0x09)
  if (tab === -1) return null
  const meta = field.subarray(0, tab).toString('utf8').split(' ')
  if (meta.length !== 3) return null
  return { mode: meta[0], type: meta[1], oid: meta[2], path: field.subarray(tab + 1) }
}

function baseIssue(code, message) {
  return { severity: 'error', code, path: '$', message }
}

function missingBaseState() {
  return { exists: false, bytes: null, snapshot: null, decodeIssue: null }
}

function invalidBaseState(issue, bytes = null) {
  return { exists: true, bytes, snapshot: null, decodeIssue: issue }
}

function findTreeEntry(listed, rel) {
  for (const field of splitNul(listed.bytes)) {
    const parsed = parseTreeEntry(field)
    if (parsed !== null && parsed.path.equals(Buffer.from(rel, 'utf8'))) return parsed
  }
  return null
}

function captureBaseBlob(root, key, planSha, env) {
  const rel = snapshotRel(key)
  const shown = gitBytes(root, ['show', `${planSha}:${rel}`], env)
  if (!shown.ok) return invalidBaseState(baseIssue('unreadable_snapshot', 'base 快照对象缺失或不是普通文件'))
  const decoded = decodeSnapshotBytes(shown.bytes)
  if (decoded.ok) return { exists: true, bytes: shown.bytes, snapshot: decoded.value, decodeIssue: null }
  return invalidBaseState(decoded.issue, shown.bytes)
}

function captureBaseState(root, key, planSha, env) {
  const rel = snapshotRel(key)
  const listed = gitBytes(root, ['ls-tree', '-z', planSha, '--', rel], env)
  if (!listed.ok) return missingBaseState()
  const entry = findTreeEntry(listed, rel)
  if (entry === null) return missingBaseState()
  if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
    return invalidBaseState(baseIssue('invalid_file', `base 快照不是普通文件（${entry.mode} ${entry.type}）`))
  }
  return captureBaseBlob(root, key, planSha, env)
}

function captureChangedEntries(root, key, planSha, headSha, env) {
  const result = spawnSync('git', gitArgs(root, [
    'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', planSha, headSha,
  ]), { encoding: 'buffer', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER })
  if (result.error) return { ok: false, error: result.error.message, entries: [] }
  if (result.status !== 0) {
    return { ok: false, error: stripOneNewline(result.stderr?.toString('utf8') ?? '') || `git diff-tree 退出码 ${String(result.status)}`, entries: [] }
  }
  const entries = []
  const seen = new Set()
  for (const raw of splitNul(result.stdout)) {
    const entry = pathEntryFromBytes(raw)
    if (entry.valid) {
      if (seen.has(entry.key)) continue
      seen.add(entry.key)
    }
    entries.push(entry)
  }
  const rel = snapshotRel(key)
  if (!seen.has(rel)) entries.push(pathEntryFromBytes(Buffer.from(rel, 'utf8')))
  return { ok: true, entries }
}

function planRefContext(refs, key) {
  if (!refs.ok) return { planRefs: [], planRef: null }
  const prefix = `${SNAPSHOT_REF_PREFIX}${key}-`
  const planRefs = refs.refs.filter((ref) => ref.name.startsWith(prefix))
  return { planRefs, planRef: planRefs.length === 1 ? planRefs[0] : null }
}

function captureHeadShowFor(snapshot, root, key, headSha, env) {
  if (snapshot.existing?.exists !== true) return { ok: false, bytes: null, error: '快照不存在' }
  return captureHeadShow(root, key, headSha, env)
}

function captureBaseFor(sha, root, key, env) {
  if (sha === null || !SHA_RE.test(sha)) return missingBaseState()
  return captureBaseState(root, key, sha, env)
}

function captureChangedFor(mergeBase, headSha, root, key, env) {
  if (!mergeBase.ok || !SHA_RE.test(mergeBase.sha ?? '') || !SHA_RE.test(headSha ?? '')) {
    return { ok: false, error: '没有可用的合并基或 HEAD', entries: [] }
  }
  return captureChangedEntries(root, key, mergeBase.sha, headSha, env)
}

function captureHotFacts(root, key, changed, env) {
  if (!changed.ok || !hasHotFileChanges(changed.entries, key)) return { hotFileFacts: null, hotFileError: '' }
  try {
    return {
      hotFileFacts: readHotFileFacts({ root, key, maxBuffer: GIT_MAX_BUFFER, env: gitEnv(env) }),
      hotFileError: '',
    }
  } catch (error) {
    return { hotFileFacts: null, hotFileError: error instanceof Error ? error.message : String(error) }
  }
}

function captureRepoState(root, key, env) {
  const status = captureStatus(root, env)
  const refs = captureRefs(root, env)
  const { planRefs, planRef } = planRefContext(refs, key)
  const headSha = status.ok ? status.headSha : null
  const mergeBase = captureMergeBase(root, planRef?.sha ?? null, headSha, env)
  const index = captureIndex(root, key, env)
  const sparse = captureSparse(root, env)
  const snapshot = captureSnapshot(root, key)
  const headShow = captureHeadShowFor(snapshot, root, key, headSha, env)
  const base = captureBaseFor(mergeBase.ok ? mergeBase.sha : null, root, key, env)
  const tip = planRef === null ? missingBaseState() : captureBaseState(root, key, planRef.sha, env)
  const changed = captureChangedFor(mergeBase, headSha, root, key, env)
  const { hotFileFacts, hotFileError } = captureHotFacts(root, key, changed, env)
  return {
    status, headSha, refs, planRefs, planRef, mergeBase, index, sparse, snapshot, headShow,
    base, tip, changed, hotFileFacts, hotFileError,
  }
}

function validateFlagsState(state, issues) {
  if (state.sparse.ok && state.sparse.value === 'true') {
    fail(issues, 'finish_sparse_checkout', '仓库启用了稀疏检出（core.sparseCheckout=true），工作区不完整，无法确认 Finish 前的改动；请先关闭稀疏检出再重试')
    return
  }
  if (!state.index.ok) {
    fail(issues, 'finish_git_flags', `无法读取 git 索引标记：${boundedQuote(state.index.error)}`)
    return
  }
  if (state.index.flagged.length === 0) return
  fail(issues, 'finish_index_flags', `工作区有 ${String(state.index.flagged.length)} 个带 assume-unchanged 或 skip-worktree 标记的文件（最多列 ${String(LISTED)} 个）：${cappedList(state.index.flagged, { limit: LISTED })}；这些标记会让 git 漏报改动，下一步：用 git update-index --no-assume-unchanged / --no-skip-worktree 清除标记后再重试`)
}

function validateSnapshotTracking(state, key, issues) {
  const rel = snapshotRel(key)
  if (state.index.ok && !state.index.snapshotTracked) {
    fail(issues, 'finish_snapshot_untracked', `快照 ${rel} 还未被 git 跟踪`)
  }
  if (state.status.ok && state.status.entries.length > 0) {
    const text = state.status.entries.map((entry) => entry.toString('utf8')).join('\n')
    fail(issues, 'finish_worktree_dirty', `工作区或暂存区不干净：${boundedQuote(text)}`)
  }
}

function validateSnapshotHead(state, key, existing, issues) {
  if (!state.index.ok || !state.index.snapshotTracked) return
  const rel = snapshotRel(key)
  if (!state.headShow.ok) {
    fail(issues, 'finish_snapshot_uncommitted', `快照 ${rel} 未出现在 HEAD 提交中，无法确认工作区与 HEAD 一致`)
    return
  }
  if (existing.originalBytes === null) return
  const head = decodeSnapshotBytes(state.headShow.bytes)
  const worktree = decodeSnapshotBytes(existing.originalBytes)
  let same
  if (head.ok && worktree.ok) same = canonicalJson(worktree.value) === canonicalJson(head.value)
  else same = existing.originalBytes.equals(state.headShow.bytes)
  if (!same) {
    fail(issues, 'finish_snapshot_uncommitted', `快照 ${rel} 的工作区内容与 HEAD 提交不一致`)
  }
}

function validateSnapshotState(state, key, issues) {
  if (state.snapshot.pathError !== null) {
    fail(issues, 'finish_snapshot_path', state.snapshot.pathError)
    return { existing: null, snapshot: null }
  }
  const existing = state.snapshot.existing
  for (const issue of existing.issues) issues.push(issue)
  if (!existing.exists) {
    fail(issues, 'finish_snapshot_missing', `快照 ${snapshotRel(key)} 不存在`)
    return { existing, snapshot: null }
  }
  validateSnapshotTracking(state, key, issues)
  validateSnapshotHead(state, key, existing, issues)
  return { existing, snapshot: existing.snapshot }
}

function validateBranchContext(state, key, issues) {
  if (!state.status.ok) return { branch: null, parsed: null }
  if (state.status.branch === null) {
    fail(issues, 'finish_branch', 'HEAD 不在分支上，无法确定 Task 分支')
    return { branch: null, parsed: null }
  }
  const branch = state.status.branch
  const parsed = parseBranch(branch)
  if (parsed === null || parsed.kind !== 'task' || parsed.key !== key) {
    fail(issues, 'finish_branch', `当前分支必须是 task/${key}-<n>-<slug>（实际 ${boundedQuote(branch)}）`)
    return { branch, parsed }
  }
  return { branch, parsed }
}

function checkBranchTarget(tasks, key, taskKey, branchContext, target, issues) {
  if (branchContext.parsed === null || branchContext.parsed.kind !== 'task' || branchContext.parsed.key !== key) return
  const { candidates, matches } = matchTargetTask(tasks, key, branchContext.branch)
  if (matches.length !== 1) {
    const detail = matches.length === 0
      ? `快照里没有 key 为 ${candidates.map((value) => boundedQuote(value)).join(' 或 ')} 的 Task（现有 Task：${cappedList(tasks.map((task) => task.key), { limit: LISTED })}）`
      : `同时匹配 ${matches.map((task) => boundedQuote(task.key)).join('、')}，必须恰好一个`
    fail(issues, 'finish_branch_target', `分支 ${boundedQuote(branchContext.branch)} ${detail}`)
    return
  }
  if (target !== undefined && matches[0].key !== taskKey) {
    fail(issues, 'finish_task_branch_mismatch', `参数 Task ${boundedQuote(taskKey)} 与分支对应的目标 Task ${boundedQuote(matches[0].key)} 不一致`)
  }
}

function checkDependencies(tasks, target, issues) {
  const byKey = new Map(tasks.map((task) => [task.key, task]))
  for (const dependency of target.dependsOn) {
    const task = byKey.get(dependency)
    if (task === undefined) {
      fail(issues, 'finish_dependency_missing', `依赖 Task ${boundedQuote(dependency)} 在快照中不存在`)
    } else if (task.finish === null) {
      fail(issues, 'finish_dependency_unfinished', `依赖 Task ${boundedQuote(dependency)} 尚未有 Finish`)
    }
  }
}

function checkTargetTask(tasks, key, taskKey, branchContext, issues) {
  const target = tasks.find((task) => task.key === taskKey)
  checkBranchTarget(tasks, key, taskKey, branchContext, target, issues)
  if (target === undefined) {
    fail(issues, 'finish_task_missing', `快照中没有目标 Task ${boundedQuote(taskKey)}（现有 Task：${cappedList(tasks.map((task) => task.key), { limit: LISTED })}）`)
    return
  }
  if (target.finish !== null) {
    fail(issues, 'finish_task_already_finished', `目标 Task ${boundedQuote(taskKey)} 已有 Finish：${JSON.stringify(target.finish)}；本命令不覆盖、不删除已有 Finish`)
    return
  }
  checkDependencies(tasks, target, issues)
  if (target.sensitivity === 'high' && target.approval?.decision !== 'approved') {
    fail(issues, 'finish_approval_required', `高敏感 Task ${boundedQuote(taskKey)} 需要批准，实际 approval.decision=${JSON.stringify(target.approval?.decision ?? null)}`)
  }
}

function checkTaskContext(snapshot, key, taskKey, branchContext, issues) {
  if (snapshot === null) return
  checkTargetTask(snapshot.tasks, key, taskKey, branchContext, issues)
}

function checkEffectiveChanges(root, key, base, headSha, env, issues) {
  const rel = snapshotRel(key)
  const result = spawnSync('git', gitArgs(root, [
    'diff', '--quiet', base, headSha, '--', '.', `:(exclude)${rel}`,
  ]), { encoding: 'utf8', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER })
  if (result.error) {
    fail(issues, 'finish_diff', `无法比较合并基与 HEAD：${boundedQuote(result.error.message)}`)
    return
  }
  if (result.status === 0) {
    fail(issues, 'finish_no_commits', `HEAD 相对合并基 ${base.slice(0, 12)} 除快照 ${rel} 外没有改动`)
    return
  }
  if (result.status !== 1) {
    const detail = stripOneNewline(result.stderr ?? '') || `git diff 退出码 ${String(result.status)}`
    fail(issues, 'finish_diff', `无法比较合并基与 HEAD：${boundedQuote(detail)}`)
  }
}

function checkTipTargetFinish(tipState, key, taskKey, issues) {
  if (!tipState.exists) return
  if (tipState.decodeIssue !== null || tipState.snapshot === null) {
    const detail = tipState.decodeIssue?.message ?? '快照内容无效'
    fail(issues, 'finish_tip_snapshot_invalid', `Plan 引用 tip 快照无法解析：${boundedQuote(detail)}；无法确认 tip 快照里是否已有 Finish，拒绝写入`)
    return
  }
  const validation = validateGitSnapshot(tipState.snapshot, key)
  if (!validation.ok) {
    fail(issues, 'finish_tip_snapshot_invalid', 'Plan 引用 tip 快照校验失败，无法确认目标 Task 是否已有 Finish，拒绝写入')
    return
  }
  const tipTask = tipState.snapshot.tasks.find((task) => task.key === taskKey)
  if (tipTask === undefined || tipTask.finish === null) return
  fail(issues, 'finish_base_already_finished', `Plan 引用 tip 快照里目标 Task ${boundedQuote(taskKey)} 已有 Finish：${JSON.stringify(tipTask.finish)}；下一步：先按 reopen 流程处理这个 Task，不能直接替换已有 Finish`)
}

function checkBaseTargetFinish(baseSnapshot, taskKey, issues) {
  const baseTask = baseSnapshot.tasks.find((task) => task.key === taskKey)
  if (baseTask === undefined || baseTask.finish === null) return false
  fail(issues, 'finish_base_already_finished', `合并基里目标 Task ${boundedQuote(taskKey)} 已有 Finish：${JSON.stringify(baseTask.finish)}；下一步：先按 reopen 流程处理这个 Task，不能直接替换已有 Finish`)
  return true
}

function decodeBaseSnapshot(baseState, issues) {
  if (baseState.decodeIssue !== null) {
    fail(issues, 'finish_base_snapshot_invalid', `合并基快照无法解析：${baseState.decodeIssue.message}`)
    return null
  }
  if (!baseState.exists || baseState.bytes === null) {
    fail(issues, 'finish_base_snapshot_missing', '合并基没有快照文件，无法确认本次改动只包含目标 Finish')
    return null
  }
  const decoded = baseState.snapshot === null ? decodeSnapshotBytes(baseState.bytes) : { ok: true, value: baseState.snapshot }
  if (!decoded.ok) {
    fail(issues, 'finish_base_snapshot_invalid', `合并基快照无法解析：${decoded.issue.message}`)
    return null
  }
  return decoded.value
}

function validateGitSnapshot(value, key) {
  return validateSnapshot(value, { pathExists: () => true, expectedKey: key })
}

function validateBaseSnapshotValue(value, key, issues) {
  const result = validateGitSnapshot(value, key)
  if (result.ok) return true
  for (const issue of result.issues.filter((found) => found.severity === 'error')) {
    fail(issues, `finish_base_snapshot_${issue.code}`, `合并基快照校验失败：${issue.message}`)
  }
  return false
}

function checkBaseSnapshotDiff(baseValue, snapshot, taskKey, issues) {
  const diffs = snapshotDifferences(baseValue, snapshot, taskKey)
  if (diffs.length === 0) return
  const paths = cappedList(diffs.map((entry) => entry.path), { limit: LISTED })
  fail(issues, 'finish_snapshot_diff', `合并基快照与 HEAD 快照除目标 Task ${boundedQuote(taskKey)} 的 Finish 外有 ${String(diffs.length)} 处差异：${paths}`)
}

function checkBaseSnapshot(baseState, snapshot, key, taskKey, issues) {
  const value = decodeBaseSnapshot(baseState, issues)
  if (value === null) return null
  if (!validateBaseSnapshotValue(value, key, issues)) return null
  checkBaseTargetFinish(value, taskKey, issues)
  if (snapshot !== null) checkBaseSnapshotDiff(value, snapshot, taskKey, issues)
  return value
}

function validateHead(state, issues) {
  if (!state.status.ok) return null
  if (!SHA_RE.test(state.headSha ?? '')) {
    fail(issues, 'finish_head', '无法读取当前 HEAD 提交')
    return null
  }
  return state.headSha
}

function resolveGitReferences(state, key, context, issues) {
  if (!state.refs.ok) {
    fail(issues, 'finish_plan_ref', `无法读取 Plan 远端引用：${boundedQuote(state.refs.error)}`)
    return false
  }
  const prefix = `${SNAPSHOT_REF_PREFIX}${key}-`
  if (state.planRefs.length !== 1) {
    const names = state.planRefs.map((ref) => ref.name)
    fail(issues, 'finish_plan_ref', `需要恰好一个 ${prefix}* 远端引用，实际 ${String(names.length)} 个${names.length > 0 ? `：${names.join('、')}` : ''}`)
    return false
  }
  context.planRef = state.planRef
  if (!state.mergeBase.ok || !SHA_RE.test(state.mergeBase.sha ?? '')) {
    fail(issues, 'finish_merge_base', `无法计算 ${state.planRef.name} 与 HEAD 的合并基`)
    return false
  }
  context.mergeBase = state.mergeBase.sha
  return true
}

function validateGitState(root, key, taskKey, snapshot, state, env, issues) {
  const headSha = validateHead(state, issues)
  const context = { headSha, mergeBase: null, baseSnapshot: null, planRef: null }
  if (headSha === null) return context
  if (!resolveGitReferences(state, key, context, issues)) return context
  checkEffectiveChanges(root, key, context.mergeBase, state.headSha, env, issues)
  context.baseSnapshot = checkBaseSnapshot(state.base, snapshot, key, taskKey, issues)
  if (!issues.some((issue) => issue.code === 'finish_base_already_finished')) {
    checkTipTargetFinish(state.tip, key, taskKey, issues)
  }
  if (!state.changed.ok) {
    fail(issues, 'finish_diff_paths', `无法列出合并基到 HEAD 的改动：${boundedQuote(state.changed.error)}`)
  }
  if (state.hotFileError !== '') {
    fail(issues, 'finish_hot_files', `无法读取 hot file 事实：${boundedQuote(state.hotFileError)}`)
  }
  return context
}

function treePathProbe(root, commit, env) {
  const cache = new Map()
  return (path) => {
    if (!cache.has(path)) {
      const result = gitBytes(root, ['cat-file', '-e', `${commit}:${path}`], env)
      cache.set(path, result.ok)
    }
    return cache.get(path)
  }
}

function packageJsonChanged(root, base, head, env) {
  const before = gitText(root, ['show', `${base}:package.json`], env)
  const after = gitText(root, ['show', `${head}:package.json`], env)
  return packageJsonVersionChanged(before.ok ? before.text : '', after.ok ? after.text : '')
}

function baseBranchName(planRefName) {
  if (planRefName.startsWith('refs/remotes/origin/')) return planRefName.slice('refs/remotes/origin/'.length)
  if (planRefName.startsWith('refs/heads/')) return planRefName.slice('refs/heads/'.length)
  return planRefName
}

function attachBaseRuleFacts(input, state) {
  if (!state.base.exists) return
  if (state.base.decodeIssue !== null) input.baseDecodeIssues = [state.base.decodeIssue]
  if (state.base.snapshot !== null) input.baseSnapshot = state.base.snapshot
  if (state.hotFileFacts !== null) input.hotFileFacts = state.hotFileFacts
}

function attachPackageJsonFacts(root, input, entries, gitContext, env) {
  if (!entries.some((entry) => entry.valid && entry.text === 'package.json')) return
  input.packageJsonVersionChanged = packageJsonChanged(root, gitContext.mergeBase, gitContext.headSha, env)
}

function buildTaskPrInput(root, branchContext, gitContext, headSnapshot, state, env) {
  const entries = state.changed.entries
  const input = {
    prContext: true,
    eventName: 'pull_request',
    localPr: false,
    headBranch: branchContext.branch,
    baseBranch: baseBranchName(state.planRef.name),
    changed: entries.map((entry) => entry.display),
    changedEntries: entries,
    allowMissingSnapshot: true,
    baseSnapshotExists: state.base.exists,
    basePathExists: treePathProbe(root, gitContext.mergeBase, env),
    pathExists: treePathProbe(root, gitContext.headSha, env),
    headSnapshotExists: true,
    headSnapshot,
    gitContext: { root, baseSha: gitContext.mergeBase, headSha: gitContext.headSha, env },
  }
  attachBaseRuleFacts(input, state)
  attachPackageJsonFacts(root, input, entries, gitContext, env)
  if (state.hotFileFacts !== null) input.hotFileFacts = state.hotFileFacts
  return input
}

function recordRuleResults(issues, result) {
  for (const error of result.errors ?? []) {
    fail(issues, `finish_rule_${String(error.rule ?? 'unknown')}`, error.message)
  }
  for (const warning of result.warnings ?? []) {
    issues.push({
      severity: 'warning',
      code: warning.code ?? `finish_rule_${String(warning.rule ?? 'unknown')}`,
      path: '$',
      message: warning.message,
    })
  }
}

function checkTaskPrRules(root, key, branchContext, gitContext, headSnapshot, state, env, issues) {
  const input = buildTaskPrInput(root, branchContext, gitContext, headSnapshot, state, env)
  try {
    attachReferenceFacts(root, gitContext.headSha, input, gitEnv(env))
    recordRuleResults(issues, evaluatePlanCheck(input))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    fail(issues, 'finish_rule_evaluation', `无法评估 PR 规则：${boundedQuote(detail)}`)
  }
}

function indexEqual(initial, current) {
  if (initial.ok !== current.ok) return false
  if (!initial.ok) return initial.error === current.error
  if (initial.snapshotTracked !== current.snapshotTracked) return false
  if (initial.flagged.length !== current.flagged.length) return false
  return initial.flagged.every((value, index) => value === current.flagged[index])
}

function refsEqual(initial, current) {
  if (initial.ok !== current.ok) return false
  if (!initial.ok) return initial.error === current.error
  if (initial.refs.length !== current.refs.length) return false
  return initial.refs.every((ref, index) => ref.name === current.refs[index].name && ref.sha === current.refs[index].sha)
}

function mergeBaseEqual(initial, current) {
  if (initial.ok !== current.ok) return false
  return !initial.ok || initial.sha === current.sha
}

function currentPlanRef(currentRefs, key) {
  if (!currentRefs.ok) return null
  const prefix = `${SNAPSHOT_REF_PREFIX}${key}-`
  const planRefs = currentRefs.refs.filter((ref) => ref.name.startsWith(prefix))
  return planRefs.length === 1 ? planRefs[0] : null
}

function verifyPreStatusState(root, key, env, initial, changed) {
  const currentIndex = captureIndex(root, key, env)
  const currentSparse = captureSparse(root, env)
  if (!indexEqual(initial.index, currentIndex)) changed.push('索引标记')
  if (initial.sparse.value !== currentSparse.value || initial.sparse.ok !== currentSparse.ok) changed.push('稀疏检出')
  const currentRefs = captureRefs(root, env)
  if (!refsEqual(initial.refs, currentRefs)) changed.push('Plan 引用')
  const ref = currentPlanRef(currentRefs, key)
  const currentMergeBase = ref === null
    ? { ok: false, sha: null, error: '没有唯一的 Plan 引用' }
    : captureMergeBase(root, ref.sha, initial.headSha, env)
  if (!mergeBaseEqual(initial.mergeBase, currentMergeBase)) changed.push('合并基')
}

function statusChanges(initial, status) {
  const changed = []
  if (status.branch !== initial.status.branch) changed.push('当前分支')
  if (status.headSha !== initial.status.headSha) changed.push('HEAD')
  const entriesEqual = status.entries.length === initial.status.entries.length
    && status.entries.every((entry, index) => entry.equals(initial.status.entries[index]))
  if (!entriesEqual) changed.push('工作区/暂存区状态')
  return changed
}

function verifyWriteState(root, key, env, initial, issues) {
  const changed = []
  verifyPreStatusState(root, key, env, initial, changed)
  // The final git call returns branch, HEAD, and worktree state together.
  const status = captureStatus(root, env)
  if (!status.ok) {
    fail(issues, 'finish_state_changed', `写入前无法复核仓库状态（${boundedQuote(status.error)}）；请重跑命令`)
    return
  }
  changed.push(...statusChanges(initial, status))
  if (changed.length > 0) {
    fail(issues, 'finish_state_changed', `检查后仓库状态已变化（${changed.join('、')}）；请重跑命令`)
  }
}

function buildUpdatedSnapshot(snapshot, key, taskKey, headSha, by, at) {
  const base = { at, by, headSha }
  const finish = { ...base, checksum: finishChecksum(key, taskKey, base) }
  const tasks = snapshot.tasks.map((task) => (task.key === taskKey ? { ...task, finish } : task))
  return { snapshot: { ...snapshot, tasks }, finish }
}

function snapshotTextFor(existing, snapshot) {
  const text = JSON.stringify(snapshot, null, 2)
  const original = existing?.originalBytes?.toString('utf8') ?? ''
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const body = newline === '\r\n' ? text.replaceAll('\n', '\r\n') : text
  if (original.endsWith('\r\n')) return `${body}\r\n`
  if (original.endsWith('\n')) return `${body}\n`
  return original === '' ? `${body}\n` : body
}

function checkUpdatedSnapshot(before, after, key, taskKey, issues) {
  const diffs = snapshotDifferences(before, after, taskKey)
  if (diffs.length > 0 || after.checksum !== before.checksum) {
    fail(issues, 'finish_internal_invariant', '内部校验失败：除目标 Finish 外的快照内容发生变化')
    return
  }
  const result = validateSnapshot(after, { pathExists: () => true, expectedKey: key })
  if (!result.ok) {
    for (const issue of result.issues.filter((found) => found.severity === 'error')) {
      fail(issues, `finish_invalid_${issue.code}`, `新快照校验失败：${issue.message}`, issue.path ?? '$')
    }
  }
}

function reportFailure(parsed, issues, io) {
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ ok: false, key: parsed.key, ...issueView(issues) }, null, 2)}\n`)
  } else {
    for (const issue of issues) io.stdout.write(`${formatIssue(issue)}\n`)
  }
}

function nextSteps(parsed, written) {
  const rel = snapshotRel(parsed.key)
  if (!written) return [`加 --write 写入 ${rel}；本命令不执行 git add/commit/push`]
  return [`git add ${rel}`, `git commit -m ${JSON.stringify(`plan: finish ${parsed.finish}`)}`, 'git push']
}

function reportSuccess(parsed, info, io) {
  const warnings = info.issues.filter((issue) => issue.severity === 'warning')
  const allowed = { ok: true, key: parsed.key, task: parsed.finish, written: info.written, path: snapshotRel(parsed.key), finish: info.finish, warnings, nextSteps: nextSteps(parsed, info.written) }
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify(allowed, null, 2)}\n`)
    return
  }
  const action = info.written ? '已写入' : '预览 Finish（未写入）'
  io.stdout.write(`${action} ${parsed.key} ${parsed.finish}\n`)
  io.stdout.write(`headSha: ${info.finish.headSha}\nat: ${info.finish.at}\nby: ${info.finish.by}\nchecksum: ${info.finish.checksum}\n`)
  io.stdout.write('headSha 是写入前的 HEAD；保存快照的提交会让 PR head 变化，这是已定设计。\n')
  for (const warning of warnings) io.stdout.write(`${formatIssue(warning)}\n`)
  io.stdout.write('下一步：\n')
  for (const step of nextSteps(parsed, info.written)) io.stdout.write(`  ${step}\n`)
}

function resolveRootPath(startRoot, text) {
  return isAbsolute(text) ? text : resolve(startRoot, text)
}

function rootIsAncestor(startRoot, root) {
  const realRoot = realpathSync(root)
  const realStart = realpathSync(startRoot)
  const rel = relative(realRoot, realStart)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function worktreeRoot(startRoot, env) {
  const result = gitText(startRoot, ['rev-parse', '--show-toplevel'], env)
  if (!result.ok) return { ok: false, error: `无法定位仓库根：${boundedQuote(result.stderr || 'git rev-parse 失败')}` }
  if (result.text === '') return { ok: false, error: '无法定位仓库根：git rev-parse 返回空路径' }
  const root = resolveRootPath(startRoot, result.text)
  try {
    if (!rootIsAncestor(startRoot, root)) return { ok: false, error: `仓库根 ${boundedQuote(root)} 不是当前目录的上级` }
    return { ok: true, root }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `无法验证仓库根：${boundedQuote(detail)}` }
  }
}

function checkOrReport(issues, parsed, io) {
  if (!issues.some((issue) => issue.severity === 'error')) return false
  reportFailure(parsed, issues, io)
  return true
}

function prepareFinish(root, parsed, io) {
  const issues = []
  const state = captureRepoState(root, parsed.key, io.env)
  validateFlagsState(state, issues)
  const snapshotContext = validateSnapshotState(state, parsed.key, issues)
  const branchContext = validateBranchContext(state, parsed.key, issues)
  checkTaskContext(snapshotContext.snapshot, parsed.key, parsed.finish, branchContext, issues)
  const gitContext = validateGitState(root, parsed.key, parsed.finish, snapshotContext.snapshot, state, io.env, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  const built = buildUpdatedSnapshot(snapshotContext.snapshot, parsed.key, parsed.finish, gitContext.headSha, parsed.by, io.clock().toISOString())
  checkUpdatedSnapshot(snapshotContext.snapshot, built.snapshot, parsed.key, parsed.finish, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  checkTaskPrRules(root, parsed.key, branchContext, gitContext, built.snapshot, state, io.env, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  return { issues, snapshotContext, state, built }
}

function writeFinishedSnapshot(root, parsed, io, prepared) {
  verifyWriteState(root, parsed.key, io.env, prepared.state, prepared.issues)
  if (checkOrReport(prepared.issues, parsed, io)) return EXIT_INVALID
  const target = assertSnapshotUnchanged(root, parsed.key, prepared.snapshotContext.existing)
  const warning = writeSnapshotAtomicWith(target, snapshotTextFor(prepared.snapshotContext.existing, prepared.built.snapshot), io.atomicOps)
  if (warning !== null) {
    prepared.issues.push({ severity: 'warning', code: 'write_unconfirmed', path: snapshotRel(parsed.key), message: warning })
  }
  reportSuccess(parsed, { finish: prepared.built.finish, issues: prepared.issues, written: true }, io)
  return EXIT_OK
}

export async function runSnapshotFinish(startRoot, parsed, io) {
  try {
    const resolved = worktreeRoot(startRoot, io.env)
    if (!resolved.ok) {
      const issues = []
      fail(issues, 'finish_git_root', resolved.error)
      reportFailure(parsed, issues, io)
      return EXIT_INVALID
    }
    const root = resolved.root
    const prepared = prepareFinish(root, parsed, io)
    if (prepared.exit !== undefined) return prepared.exit
    if (!parsed.write) {
      reportSuccess(parsed, { finish: prepared.built.finish, issues: prepared.issues, written: false }, io)
      return EXIT_OK
    }
    return writeFinishedSnapshot(root, parsed, io, prepared)
  } catch (error) {
    if (error instanceof SnapshotChangedError) {
      io.stderr.write(`dev:plan: ${error.message}\n`)
      return EXIT_INVALID
    }
    if (error instanceof SnapshotPathError) {
      io.stderr.write(`dev:plan: ${error.message}\n`)
      return EXIT_USAGE
    }
    throw error
  }
}
