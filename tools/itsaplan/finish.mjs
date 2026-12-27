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
import { matchTargetTask, parseBranch, snapshotDifferences } from '../plan/check.mjs'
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

function gitText(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'utf8', env, maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, text: '', stderr: result.error.message }
  return { ok: result.status === 0, text: result.stdout.trim(), stderr: result.stderr.trim() }
}

function gitBytes(root, args, env) {
  const result = spawnSync('git', gitArgs(root, args), {
    encoding: 'buffer', env, maxBuffer: GIT_MAX_BUFFER,
  })
  if (result.error) return { ok: false, bytes: null, stderr: result.error.message }
  return { ok: result.status === 0, bytes: result.stdout, stderr: result.stderr.toString('utf8').trim() }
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
  ]), { encoding: 'utf8', env, maxBuffer: GIT_MAX_BUFFER })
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

function checkBaseSnapshot(baseBytes, snapshot, key, taskKey, issues) {
  if (baseBytes === null) {
    fail(issues, 'finish_base_snapshot_missing', '合并基没有快照文件，无法确认本次改动只包含目标 Finish')
    return
  }
  const decoded = decodeSnapshotBytes(baseBytes)
  if (!decoded.ok) {
    fail(issues, 'finish_base_snapshot_invalid', `合并基快照无法解析：${decoded.issue.message}`)
    return
  }
  const result = validateSnapshot(decoded.value, { pathExists: () => true, expectedKey: key })
  if (!result.ok) {
    for (const issue of result.issues.filter((found) => found.severity === 'error')) {
      fail(issues, `finish_base_snapshot_${issue.code}`, `合并基快照校验失败：${issue.message}`)
    }
    return
  }
  if (snapshot === null) return
  const diffs = snapshotDifferences(decoded.value, snapshot, taskKey)
  if (diffs.length > 0) {
    const paths = cappedList(diffs.map((entry) => entry.path), { limit: LISTED })
    fail(issues, 'finish_snapshot_diff', `合并基快照与 HEAD 快照除目标 Task ${boundedQuote(taskKey)} 的 Finish 外有 ${String(diffs.length)} 处差异：${paths}`)
  }
}

function checkGitContext(root, key, taskKey, snapshot, env, issues) {
  const head = gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}'], env)
  if (!head.ok || !/^[0-9a-f]{40}$/u.test(head.text)) {
    fail(issues, 'finish_head', '无法读取当前 HEAD 提交')
    return null
  }
  const headSha = head.text
  const planRef = findPlanRefs(root, key, env, issues)
  if (planRef === null) return headSha
  const mergeBase = checkMergeBase(root, key, planRef, headSha, env, issues)
  if (mergeBase === null) return headSha
  const base = gitBytes(root, ['show', `${mergeBase}:${snapshotRel(key)}`], env)
  checkBaseSnapshot(base.ok ? base.bytes : null, snapshot, key, taskKey, issues)
  return headSha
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

export async function runSnapshotFinish(root, parsed, io) {
  try {
    const issues = []
    const snapshotContext = readSnapshotContext(root, parsed.key, io.env, issues)
    const branchContext = readBranchContext(root, parsed.key, io.env, issues)
    checkTaskContext(snapshotContext.snapshot, parsed.key, parsed.finish, branchContext, issues)
    const headSha = checkGitContext(root, parsed.key, parsed.finish, snapshotContext.snapshot, io.env, issues)
    if (issues.some((issue) => issue.severity === 'error')) {
      reportFailure(parsed, issues, io)
      return EXIT_INVALID
    }
    const built = buildUpdatedSnapshot(snapshotContext.snapshot, parsed.key, parsed.finish, headSha, parsed.by, io.clock().toISOString())
    checkUpdatedSnapshot(snapshotContext.snapshot, built.snapshot, parsed.key, parsed.finish, issues)
    if (issues.some((issue) => issue.severity === 'error')) {
      reportFailure(parsed, issues, io)
      return EXIT_INVALID
    }
    if (!parsed.write) {
      reportSuccess(parsed, { finish: built.finish, issues, written: false }, io)
      return EXIT_OK
    }
    const target = assertSnapshotUnchanged(root, parsed.key, snapshotContext.existing)
    const warning = writeSnapshotAtomicWith(target, snapshotTextFor(snapshotContext.existing, built.snapshot), io.atomicOps)
    if (warning !== null) {
      issues.push({ severity: 'warning', code: 'write_unconfirmed', path: snapshotRel(parsed.key), message: warning })
    }
    reportSuccess(parsed, { finish: built.finish, issues, written: true }, io)
    return EXIT_OK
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
