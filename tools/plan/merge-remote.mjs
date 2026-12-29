import { canonicalJson } from './snapshot.mjs'
import { spawnSync } from 'node:child_process'
import { cleanedGitEnv, matchTargetTask, parseBranch } from './check.mjs'
import { isLowerHexSha, isUtcTimestamp } from './format.mjs'
import { PlanWriteError } from './write.mjs'

const HOST = 'github.com'
const LIMIT = 4096
const FIELDS = 'number,state,isDraft,mergeStateStatus,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,mergedAt,mergeCommit,reviews'
const SHA = value => isLowerHexSha(value) && value !== '0'.repeat(40)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function check(valid, code, message, details) {
  if (!valid) throw new PlanWriteError(code, message, details)
}

function failure(code, message) {
  const error = new PlanWriteError(code, message)
  error.exitCode = 2
  return error
}

function timedOut(result) {
  return result?.timedOut || result?.error?.code === 'ETIMEDOUT'
}

function execute(run, args) {
  let result
  try { result = run(args) } catch (error) {
    throw failure(error.code === 'ETIMEDOUT' ? 'gh_timeout' : 'gh_failed', '外部查询失败')
  }
  if (timedOut(result)) throw failure('gh_timeout', '外部查询超时')
  if (result?.status !== 0 || result.error) throw failure('gh_failed', '外部命令失败')
  return result.stdout
}

function git(options, args) {
  const run = options.git ?? (input => spawnSync('git', input, {
    cwd: options.root, encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
    env: cleanedGitEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'],
  }))
  check(options.root || options.git, 'merge_origin_invalid', '缺少可信检出目录')
  return execute(run, ['--no-replace-objects', '--no-lazy-fetch', ...args]).trim()
}

function api(options, path) {
  const raw = execute(options.gh, ['api', '--hostname', HOST, path])
  let data
  try { data = JSON.parse(raw) } catch { throw failure('gh_failed', 'GitHub 返回无效 JSON') }
  if (!object(data)) throw failure('gh_failed', 'GitHub 返回无效对象')
  return data
}

export function remoteTarget(options) {
  const url = git(options, ['remote', 'get-url', '--all', 'origin'])
  const origin = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/u.exec(url)
  check(origin, 'merge_origin_invalid', '需要唯一的 GitHub origin')
  const repo = api(options, 'repos/' + origin[1])
  check(Number.isSafeInteger(repo.id) && repo.id > 0 && repo.full_name?.toLowerCase() === origin[1].toLowerCase(),
    'merge_origin_invalid', '仓库身份不符')
  const prefix = 'refs/remotes/origin/'
  const refs = git(options, ['for-each-ref', '--format=%(refname)', prefix + 'plan/' + options.planKey + '-*']).split('\n')
  const base = refs[0].slice(prefix.length)
  check(refs.length === 1 && refs[0] === prefix + base && parseBranch(base)?.kind === 'plan'
    && parseBranch(base).key === options.planKey, 'pr_base_mismatch', '需要唯一的 Plan 分支')
  return { host: HOST, repo: repo.full_name, repoId: repo.id, base }
}

function validateView(options, target, data, head) {
  check(data.number === options.pr && data.isCrossRepository === false, 'pr_identity_mismatch', 'PR 编号或仓库不符')
  check(data.baseRefName === target.base, 'pr_base_mismatch', 'PR 目标分支不符')
  check(data.headRefOid === head && SHA(head), 'pr_head_mismatch', 'PR head 不符', { expected: head, actual: data.headRefOid })
  validateBranch(options, data)
  validateRepository(target, data)
  validateState(data)
}

function validateBranch(options, data) {
  const branch = parseBranch(data.headRefName)
  const { matches } = matchTargetTask(options.snapshot.tasks, options.planKey, data.headRefName)
  check(branch?.kind === 'task' && branch.key === options.planKey && matches.length === 1
    && matches[0].key === options.taskId, 'pr_task_mismatch', 'PR 分支未唯一匹配请求 Task')
}

function validateRepository(target, data) {
  const [owner, name] = target.repo.split('/')
  check(data.headRepository?.name === name && data.headRepositoryOwner?.login === owner,
    'pr_identity_mismatch', 'PR 来源仓库不符')
}

function validateState(data) {
  const merged = data.state === 'MERGED'
  check(merged ? isUtcTimestamp(data.mergedAt) : ['OPEN', 'CLOSED'].includes(data.state) && data.mergedAt === null && data.mergeCommit === null,
    'pr_state_invalid', 'PR 状态与合并时间不一致')
}

function sameMergeTime(view, pr) {
  if (view.state !== 'MERGED') return pr.merged_at === null
  return isUtcTimestamp(pr.merged_at) && Date.parse(pr.merged_at) === Date.parse(view.mergedAt)
}

function verifyEndpoints(pr, target, view) {
  const sameRepo = repo => repo?.id === target.repoId && repo.full_name === target.repo
  check(sameRepo(pr.base?.repo) && sameRepo(pr.head?.repo) && pr.base.ref === target.base
    && pr.head.ref === view.headRefName && pr.head.sha === view.headRefOid,
    'pr_identity_mismatch', 'REST 与 PR 首读不一致')
}

function verifyRest(options, target, view) {
  const pr = api(options, 'repos/' + target.repo + '/pulls/' + options.pr)
  const merged = view.state === 'MERGED'
  check(pr.number === options.pr && pr.state === (view.state === 'OPEN' ? 'open' : 'closed')
    && pr.merged === merged && sameMergeTime(view, pr), 'pr_identity_mismatch', 'REST 与 PR 首读不一致')
  verifyEndpoints(pr, target, view)
  return pr.merge_commit_sha
}

export function readRemote(options, head, expected, abandon = false) {
  const target = remoteTarget(options)
  const args = ['pr', 'view', String(options.pr), '--repo', HOST + '/' + target.repo, '--json', FIELDS]
  let view
  try { view = JSON.parse(execute(options.gh, args)) } catch (error) {
    if (error instanceof PlanWriteError) throw error
    throw failure('gh_failed', 'PR 返回无效 JSON')
  }
  if (!object(view)) throw failure('gh_failed', 'PR 返回无效对象')
  validateView(options, target, view, head)
  target.branch = view.headRefName
  check(!expected || canonicalJson(expected) === canonicalJson(target), 'pr_identity_mismatch', '原始目标已变化')
  const rest = verifyRest(options, target, view)
  if (view.state !== 'MERGED') return { view, target }
  const candidate = selectCommit(options, view, rest, head)
  if (!abandon) verifyCommit(options, target, candidate, head)
  return { view, target, candidate }
}

function selectCommit(options, view, rest, head) {
  const sha = typeof view.mergeCommit === 'string' ? view.mergeCommit : view.mergeCommit?.oid
  const candidate = SHA(sha) ? sha : rest
  check(SHA(candidate) && candidate !== head, 'merge_commit_missing', '缺少有效 merge commit，请核查 PR REST 结果',
    { taskId: options.taskId, pr: options.pr, head, field: 'merge_commit_sha' })
  check(!SHA(sha) || !SHA(rest) || rest === sha, 'merge_commit_conflict', '两次读取的 SHA 冲突')
  return candidate
}

function verifyCommit(options, target, sha, head) {
  const prefix = 'repos/' + target.repo
  const commit = api(options, prefix + '/commits/' + sha)
  check(commit.sha === sha && Array.isArray(commit.parents) && commit.parents.length === 2
    && SHA(commit.parents[0]?.sha) && commit.parents[1]?.sha === head, 'merge_commit_invalid', '合并提交父序不符')
  verifyAncestry(options, prefix, target, sha)
  const local = git(options, ['rev-list', '--parents', '-1', sha])
  check(local === [sha, commit.parents[0].sha, head].join(' '), 'merge_commit_invalid', '本地提交父序不符')
}

function verifyAncestry(options, prefix, target, sha) {
  const ref = api(options, prefix + '/git/ref/heads/' + target.base)
  const tip = ref.object?.sha
  check(ref.ref === 'refs/heads/' + target.base && ref.object.type === 'commit' && SHA(tip),
    'merge_commit_invalid', '无法固定目标分支 tip')
  const chain = git(options, ['rev-list', '--first-parent', '--max-count=' + LIMIT, tip]).split('\n')
  check(chain[0] === tip && chain.length <= LIMIT && chain.every(SHA) && chain.includes(sha),
    'merge_commit_invalid', '第一父链无法证明合并提交归属')
}

export function verifyGate(options, target, head) {
  const data = api(options, 'repos/' + target.repo + '/commits/' + head + '/check-runs?check_name=pr-gate&per_page=100')
  const runs = data.check_runs
  check(Array.isArray(runs) && runs.length === data.total_count && runs.length > 0 && runs.length <= 100
    && runs.every(run => run.name === 'pr-gate' && run.head_sha === head && run.status === 'completed'
      && run.conclusion === 'success' && run.app?.slug === 'github-actions'), 'pr_gate_failed', '当前 head 缺少通过的 pr-gate')
}

export function sendMerge(options, target, head) {
  execute(options.gh, ['pr', 'merge', String(options.pr), '--repo', HOST + '/' + target.repo, '--merge', '--match-head-commit', head])
}
