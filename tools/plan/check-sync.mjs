/**
 * Pure rules for sync PRs (`sync/<KEY>-<YYYYMMDD>` → `plan/<KEY>-<slug>`):
 * rules 26-27 and the review hints. Git history, tree entries, and the
 * `git merge-tree` result are read by `check.mjs` and passed in as facts.
 */
import { boundedQuote } from './format.mjs'

const MAX_LISTED = 10
const MAX_HINT_LISTED = 20

function compareText(left, right) {
  if (left < right) return -1
  return left > right ? 1 : 0
}

function cappedList(items, limit = MAX_LISTED) {
  const shown = items.slice(0, limit).map((item) => boundedQuote(item))
  const rest = items.length - shown.length
  return `${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个未列出` : ''}`
}

function entryLabel(entry) {
  if (entry === null || entry === undefined) return '不存在'
  return `${entry.mode} ${entry.type} ${entry.oid}`
}

function sameEntry(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined
  if (right === null || right === undefined) return false
  return left.mode === right.mode && left.type === right.type && left.oid === right.oid
}

function rule26Messages(facts) {
  const mergeBases = facts.mergeBases ?? []
  if (mergeBases.length === 0) {
    return [{ rule: 26, message: '规则 26：同步 PR 没有带来 main 的新提交（C 与 main 找不到合并基）；下一步：先把 origin/main 合并进同步分支' }]
  }
  if (mergeBases.length > 1) {
    return [{ rule: 26, message: `规则 26：同步 PR 的 C 与 main 有多个合并基（${cappedList(mergeBases)}）；下一步：整理分支历史后重新合并 origin/main` }]
  }
  if (facts.mergeBaseAncestorOfBase === true) {
    return [{ rule: 26, message: '规则 26：同步 PR 没有带来 main 的新提交（C 与 main 的合并基是 base 的祖先或等于 base）；下一步：先把新的 origin/main 合并进同步分支' }]
  }
  return []
}

function rule27OwnMessage(key, facts) {
  const snapshotPath = `.plan/${key}.lock.json`
  if (sameEntry(facts.baseSnapshotEntry ?? null, facts.headSnapshotEntry ?? null)) return null
  return {
    rule: 27,
    message: `规则 27：同步 PR 改动了本 Plan 的快照 ${boundedQuote(snapshotPath)}（B：${entryLabel(facts.baseSnapshotEntry)}，H：${entryLabel(facts.headSnapshotEntry)}）；下一步：恢复该快照，使同步 PR 不改动自己的快照`,
  }
}

function rawPathKey(text) {
  return Buffer.from(text, 'utf8').toString('hex')
}

function otherPlanPaths(key, facts) {
  const snapshotKey = rawPathKey(`.plan/${key}.lock.json`)
  const headEntries = facts.headPlanEntries ?? new Map()
  const mergeBaseEntries = facts.mergeBasePlanEntries ?? null
  if (mergeBaseEntries === null) return []
  const paths = [...new Set([...headEntries.keys(), ...mergeBaseEntries.keys()])]
    .filter((pathKey) => pathKey !== snapshotKey)
    .sort(compareText)
  return paths
    .filter((pathKey) => !sameEntry(headEntries.get(pathKey) ?? null, mergeBaseEntries.get(pathKey) ?? null))
    .map((pathKey) => (headEntries.get(pathKey) ?? mergeBaseEntries.get(pathKey)).display)
}

function rule27OtherMessage(key, facts) {
  const changed = otherPlanPaths(key, facts)
  if (changed.length === 0) return null
  return {
    rule: 27,
    message: `规则 27：同步 PR 改动了 .plan/ 下其他路径（H 与 M 的树条目不同）：${cappedList(changed)}；下一步：让这些路径与 main 保持一致，或从同步改动中移除`,
  }
}

function hintCategory(items) {
  return items.length === 0 ? '无' : cappedList(items, MAX_HINT_LISTED)
}

function syncHintCategories(conflicts, manual) {
  return `同步 PR 提示：有冲突、手工解决的文件：${hintCategory(conflicts)}；没有冲突、但和自动合并结果不同的文件：${hintCategory(manual)}`
}

function syncHintMessage(hints) {
  if (hints === undefined || hints === null) return null
  if (hints.error !== undefined) return `同步 PR 提示未生成：${hints.error}`
  if (hints.identical === true) return '同步 PR 提示：和自动合并结果完全一致'
  return syncHintCategories(hints.conflicts ?? [], hints.manual ?? [])
}

function historyMessages(problem) {
  if (problem === undefined || problem === null) return []
  const reason = problem.code === 'shallow_clone'
    ? '当前仓库是浅克隆'
    : '找不到 refs/remotes/origin/main'
  return [{
    rule: 26,
    code: 'sync_history_required',
    message: `规则 26：同步 PR 需要完整历史和 refs/remotes/origin/main（${reason}）；下一步：用完整历史检出并在本地有 refs/remotes/origin/main 后再检查`,
  }]
}

/**
 * Evaluate sync PR rules 26-27 and the review hints over git facts.
 *
 * @param {object} facts Sync facts gathered by `check.mjs`.
 * @param {string} key Plan KEY.
 * @returns {{errors: Array<object>, warnings: Array<object>, usage: boolean}}
 */
export function evaluateSyncRules(facts, key) {
  if (facts === undefined || facts === null) return { errors: [], warnings: [], usage: false }
  const history = historyMessages(facts.problem)
  if (history.length > 0) {
    return { errors: history, warnings: [], usage: true }
  }
  const errors = [
    ...rule26Messages(facts),
    rule27OwnMessage(key, facts),
    rule27OtherMessage(key, facts),
  ].filter((entry) => entry !== null)
  const warnings = []
  const hint = syncHintMessage(facts.hints)
  if (hint !== null) warnings.push({ rule: 27, code: 'sync_hints', message: hint })
  return { errors, warnings, usage: false }
}
