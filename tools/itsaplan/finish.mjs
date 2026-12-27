/**
 * Local-only Finish writer for `.plan/<KEY>.lock.json`.
 *
 * It never talks to ItsaPlan and never runs git add/commit/push. All checks run
 * before a preview or write; any failure lists every problem and exits 1.
 */
import { spawnSync } from 'node:child_process'
import { finishChecksum, validateSnapshot } from '../plan/snapshot.mjs'
import { decodeSnapshotBytes } from '../plan/decode.mjs'
import { boundedQuote, cappedList } from '../plan/format.mjs'
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, formatIssue, issueView } from '../plan/cli-write.mjs'
import {
  evaluatePlanCheck,
  matchTargetTask,
  packageJsonVersionChanged,
  parseBranch,
  snapshotDifferences,
} from '../plan/check.mjs'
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

function snapshotRel(key) {
  return `.plan/${key}.lock.json`
}

function fail(issues, code, message, path = '$') {
  issues.push({ severity: 'error', code, path, message })
}

function gitArgs(root, args) {
  return ['-C', root, ...args]
}

const GIT_LOCATION_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX',
]

function gitEnv(env) {
  const sanitized = { ...env }
  for (const key of GIT_LOCATION_ENV) delete sanitized[key]
  return sanitized
}

function gitText(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'utf8', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, text: '', stderr: result.error.message }
  return { ok: result.status === 0, text: result.stdout.trim(), stderr: result.stderr.trim() }
}

function gitBytes(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'buffer', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, bytes: null, stderr: result.error.message }
  return { ok: result.status === 0, bytes: result.stdout, stderr: result.stderr.toString('utf8').trim() }
}

function flagReason(tag) {
  if (tag === 'S') return 'skip-worktree'
  if (tag === 's') return 'assume-unchanged、skip-worktree'
  if (tag >= 'a' && tag <= 'z') return 'assume-unchanged'
  return null
}

function checkWorktreeFlags(root, env, issues) {
  const sparse = gitText(root, ['config', '--bool', '--get', 'core.sparseCheckout'], env)
  if (sparse.ok && sparse.text === 'true') {
    fail(issues, 'finish_sparse_checkout', '仓库启用了稀疏检出（core.sparseCheckout=true），工作区不完整，无法确认 Finish 前的改动；请先关闭稀疏检出再重试')
    return
  }
  const result = gitText(root, ['ls-files', '-v'], env)
  if (!result.ok) {
    fail(issues, 'finish_git_flags', `无法读取 git 索引标记：${boundedQuote(result.stderr)}`)
    return
  }
  const flagged = []
  for (const line of result.text.split('\n')) {
    if (line.length < 3 || line[1] !== ' ') continue
    const reason = flagReason(line[0])
    if (reason !== null) flagged.push(`${line.slice(2)}（${reason}）`)
  }
  if (flagged.length === 0) return
  fail(issues, 'finish_index_flags', `工作区有 ${String(flagged.length)} 个带 assume-unchanged 或 skip-worktree 标记的文件（最多列 ${String(LISTED)} 个）：${cappedList(flagged, { limit: LISTED })}；这些标记会让 git 漏报改动，下一步：用 git update-index --no-assume-unchanged / --no-skip-worktree 清除标记后再重试`)
}

function readSnapshotContext(root, key, env, issues) {
  let existing
  try {
    existing = loadExistingSnapshot(root, key)
  } catch (error) {
    if (!(error instanceof SnapshotPathError)) throw error
    fail(issues, 'finish_snapshot_path', error.message)
    return { existing: null, snapshot: null }
  }
  for (const issue of existing.issues) issues.push(issue)
  if (!existing.exists) {
    fail(issues, 'finish_snapshot_missing', `快照 ${snapshotRel(key)} 不存在`)
    return { existing, snapshot: null }
  }
  const rel = snapshotRel(key)
  const tracked = gitText(root, ['ls-files', '--error-unmatch', '--', rel], env)
  if (!tracked.ok) fail(issues, 'finish_snapshot_untracked', `快照 ${rel} 还未被 git 跟踪`)
  const status = gitText(root, ['status', '--porcelain', '--untracked-files=normal'], env)
  if (!status.ok) {
    fail(issues, 'finish_git_status', `无法读取工作区状态：${boundedQuote(status.stderr)}`)
  } else if (status.text !== '') {
    fail(issues, 'finish_worktree_dirty', `工作区或暂存区不干净：${boundedQuote(status.text)}`)
  }
  return { existing, snapshot: existing.snapshot }
}

function readBranchContext(root, key, env, issues) {
  const result = gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)
  if (!result.ok) {
    fail(issues, 'finish_branch', 'HEAD 不在分支上，无法确定 Task 分支')
    return { branch: null, parsed: null }
  }
  const branch = result.text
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

function findPlanRefs(root, key, env, issues) {
  const result = gitText(root, ['for-each-ref', '--format=%(refname)', SNAPSHOT_REF_PREFIX], env)
  if (!result.ok) {
    fail(issues, 'finish_plan_ref', `无法读取 Plan 远端引用：${boundedQuote(result.stderr)}`)
    return null
  }
  const prefix = `${SNAPSHOT_REF_PREFIX}${key}-`
  const refs = result.text.split('\n').filter((ref) => ref.startsWith(prefix))
  if (refs.length !== 1) {
    fail(issues, 'finish_plan_ref', `需要恰好一个 ${prefix}* 远端引用，实际 ${String(refs.length)} 个${refs.length > 0 ? `：${refs.join('、')}` : ''}`)
    return null
  }
  return refs[0]
}

function checkEffectiveChanges(root, base, headSha, key, env, issues) {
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
    fail(issues, 'finish_diff', `无法比较合并基与 HEAD：${boundedQuote(result.stderr.trim() || `git diff 退出码 ${String(result.status)}`)}`)
  }
}

function checkMergeBase(root, key, planRef, headSha, env, issues) {
  const base = gitText(root, ['merge-base', planRef, headSha], env)
  if (!base.ok || !/^[0-9a-f]{40}$/u.test(base.text)) {
    fail(issues, 'finish_merge_base', `无法计算 ${planRef} 与 HEAD 的合并基`)
    return null
  }
  checkEffectiveChanges(root, base.text, headSha, key, env, issues)
  return base.text
}

function checkBaseTargetFinish(baseSnapshot, taskKey, issues) {
  const baseTask = baseSnapshot.tasks.find((task) => task.key === taskKey)
  if (baseTask === undefined || baseTask.finish === null) return
  fail(issues, 'finish_base_already_finished', `合并基里目标 Task ${boundedQuote(taskKey)} 已有 Finish：${JSON.stringify(baseTask.finish)}；下一步：先按 reopen 流程处理这个 Task，不能直接替换已有 Finish`)
}

function checkBaseSnapshot(baseBytes, snapshot, key, taskKey, issues) {
  if (baseBytes === null) {
    fail(issues, 'finish_base_snapshot_missing', '合并基没有快照文件，无法确认本次改动只包含目标 Finish')
    return null
  }
  const decoded = decodeSnapshotBytes(baseBytes)
  if (!decoded.ok) {
    fail(issues, 'finish_base_snapshot_invalid', `合并基快照无法解析：${decoded.issue.message}`)
    return null
  }
  const result = validateSnapshot(decoded.value, { pathExists: () => true, expectedKey: key })
  if (!result.ok) {
    for (const issue of result.issues.filter((found) => found.severity === 'error')) {
      fail(issues, `finish_base_snapshot_${issue.code}`, `合并基快照校验失败：${issue.message}`)
    }
    return null
  }
  checkBaseTargetFinish(decoded.value, taskKey, issues)
  if (snapshot === null) return decoded.value
  const diffs = snapshotDifferences(decoded.value, snapshot, taskKey)
  if (diffs.length > 0) {
    const paths = cappedList(diffs.map((entry) => entry.path), { limit: LISTED })
    fail(issues, 'finish_snapshot_diff', `合并基快照与 HEAD 快照除目标 Task ${boundedQuote(taskKey)} 的 Finish 外有 ${String(diffs.length)} 处差异：${paths}`)
  }
  return decoded.value
}

function checkGitContext(root, key, taskKey, snapshot, env, issues) {
  const head = gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}'], env)
  if (!head.ok || !/^[0-9a-f]{40}$/u.test(head.text)) {
    fail(issues, 'finish_head', '无法读取当前 HEAD 提交')
    return { headSha: null, mergeBase: null, baseSnapshot: null }
  }
  const headSha = head.text
  const planRef = findPlanRefs(root, key, env, issues)
  if (planRef === null) return { headSha, mergeBase: null, baseSnapshot: null }
  const mergeBase = checkMergeBase(root, key, planRef, headSha, env, issues)
  if (mergeBase === null) return { headSha, mergeBase: null, baseSnapshot: null }
  const base = gitBytes(root, ['show', `${mergeBase}:${snapshotRel(key)}`], env)
  const baseSnapshot = checkBaseSnapshot(base.ok ? base.bytes : null, snapshot, key, taskKey, issues)
  return { headSha, mergeBase, baseSnapshot }
}

function changedPaths(root, base, head, env) {
  const result = spawnSync('git', gitArgs(root, [
    'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', base, head,
  ]), { encoding: 'buffer', env: gitEnv(env), maxBuffer: GIT_MAX_BUFFER })
  if (result.error) return { ok: false, error: result.error.message }
  if (result.status !== 0) return { ok: false, error: result.stderr.toString('utf8').trim() || `git diff-tree 退出码 ${String(result.status)}` }
  return { ok: true, paths: result.stdout.toString('utf8').split('\0').filter((path) => path !== '') }
}

function packageJsonChanged(root, base, head, env) {
  const before = gitText(root, ['show', `${base}:package.json`], env)
  const after = gitText(root, ['show', `${head}:package.json`], env)
  return packageJsonVersionChanged(before.ok ? before.text : '', after.ok ? after.text : '')
}

function checkTaskPrRules(root, key, branchContext, gitContext, headSnapshot, env, issues) {
  const diff = changedPaths(root, gitContext.mergeBase, gitContext.headSha, env)
  if (!diff.ok) {
    fail(issues, 'finish_diff_paths', `无法列出合并基到 HEAD 的改动：${boundedQuote(diff.error)}`)
    return
  }
  const result = evaluatePlanCheck({
    prContext: true,
    headBranch: branchContext.branch,
    baseBranch: `plan/${key}-finish`,
    changed: diff.paths,
    baseSnapshotExists: gitContext.baseSnapshot !== null,
    baseSnapshot: gitContext.baseSnapshot,
    basePathExists: () => true,
    pathExists: () => true,
    headSnapshotExists: true,
    headSnapshot,
    namingEntries: [],
    packageJsonVersionChanged: packageJsonChanged(root, gitContext.mergeBase, gitContext.headSha, env),
  })
  for (const error of result.errors) {
    if (error.rule >= 11 && error.rule <= 16) {
      fail(issues, `finish_rule_${String(error.rule)}`, error.message)
    }
  }
}

function captureWriteState(root, key, env) {
  const branch = gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)
  const head = gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}'], env)
  const status = gitText(root, ['status', '--porcelain', '--untracked-files=normal'], env)
  const refs = gitText(root, ['for-each-ref', '--format=%(refname) %(objectname)', SNAPSHOT_REF_PREFIX], env)
  for (const result of [branch, head, status, refs]) {
    if (!result.ok) return { ok: false, error: result.stderr || 'git 查询失败' }
  }
  const prefix = `${SNAPSHOT_REF_PREFIX}${key}-`
  const planRef = refs.text.split('\n').filter((line) => line.startsWith(prefix)).join('\n')
  const refName = planRef.split(' ')[0] ?? ''
  const merge = refName === '' ? { ok: false, text: '' } : gitText(root, ['merge-base', refName, head.text], env)
  return { ok: true, state: { branch: branch.text, headSha: head.text, status: status.text, planRef, mergeBase: merge.ok ? merge.text : null } }
}

function verifyWriteState(root, key, env, initial, issues) {
  checkWorktreeFlags(root, env, issues)
  const current = captureWriteState(root, key, env)
  if (!current.ok) {
    fail(issues, 'finish_state_changed', `写入前无法复核仓库前置条件（${boundedQuote(current.error)}）；请重跑命令`)
    return
  }
  const changed = []
  if (current.state.branch !== initial.branch) changed.push('当前分支')
  if (current.state.headSha !== initial.headSha) changed.push('HEAD')
  if (current.state.status !== initial.status) changed.push('工作区/暂存区状态')
  if (current.state.planRef !== initial.planRef) changed.push('Plan 引用')
  if (current.state.mergeBase !== initial.mergeBase) changed.push('合并基')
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

function worktreeRoot(root, env) {
  const result = gitText(root, ['rev-parse', '--show-toplevel'], env)
  return result.ok && result.text !== '' ? result.text : root
}

function checkOrReport(issues, parsed, io) {
  if (!issues.some((issue) => issue.severity === 'error')) return false
  reportFailure(parsed, issues, io)
  return true
}

function prepareFinish(root, parsed, io) {
  const issues = []
  checkWorktreeFlags(root, io.env, issues)
  const snapshotContext = readSnapshotContext(root, parsed.key, io.env, issues)
  const branchContext = readBranchContext(root, parsed.key, io.env, issues)
  checkTaskContext(snapshotContext.snapshot, parsed.key, parsed.finish, branchContext, issues)
  const gitContext = checkGitContext(root, parsed.key, parsed.finish, snapshotContext.snapshot, io.env, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  const initialState = parsed.write ? captureWriteState(root, parsed.key, io.env) : null
  if (parsed.write && !initialState.ok) {
    fail(issues, 'finish_state_changed', `写入前无法记录仓库状态（${boundedQuote(initialState.error)}）；请重跑命令`)
    reportFailure(parsed, issues, io)
    return { exit: EXIT_INVALID }
  }
  const built = buildUpdatedSnapshot(snapshotContext.snapshot, parsed.key, parsed.finish, gitContext.headSha, parsed.by, io.clock().toISOString())
  checkUpdatedSnapshot(snapshotContext.snapshot, built.snapshot, parsed.key, parsed.finish, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  checkTaskPrRules(root, parsed.key, branchContext, gitContext, built.snapshot, io.env, issues)
  if (checkOrReport(issues, parsed, io)) return { exit: EXIT_INVALID }
  return { issues, snapshotContext, initialState, built }
}

function writeFinishedSnapshot(root, parsed, io, prepared) {
  verifyWriteState(root, parsed.key, io.env, prepared.initialState.state, prepared.issues)
  if (checkOrReport(prepared.issues, parsed, io)) return EXIT_INVALID
  // The recheck narrows the window, but a branch switch or write between this
  // check and rename cannot be excluded without taking a repository lock.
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
    const root = worktreeRoot(startRoot, io.env)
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
