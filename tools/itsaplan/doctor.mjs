import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { loadMapping } from './mapping.mjs'
import { createItsaPlanClient } from './client.mjs'
import { readBoardStable, snapshotDiff } from './export.mjs'
import { COLUMN_STATE_TYPES, FIELD_TYPES } from './sync-rules.mjs'
import { runtimeDbPath, validateFile } from '../plan/cli-write.mjs'
import { parseBranch } from '../plan/check.mjs'
import { isLeaseExpired } from '../plan/lease.mjs'
import { openCurrentReadOnlyStore, STORE_SCHEMA_VERSION, verifyStore } from '../plan/store.mjs'

const VERSION = '2.1.0'
const MAX_IMAGE_BYTES = 1024 * 1024
const IMAGE_COMMAND = "docker image inspect --format '{{json .RepoTags}} {{json .RepoDigests}}'"
const REMOTE = ['connection', 'authentication', 'administrator', 'approver', 'version',
  'project', 'columns', 'issueType', 'fields', 'options', 'initiative', 'document', 'comparison', 'approvals']

function record(rows, check, status, next, details = {}) {
  rows.push({ check, status, next, ...details })
}

function result(rows, check, valid, next, details) {
  record(rows, check, valid ? 'ok' : 'fail', valid ? '无需处理' : next, details)
}

function skip(rows, checks, next) {
  for (const check of checks) record(rows, check, 'skip', next)
}

function checkPermissions(rows, home) {
  if (!home) return skip(rows, ['permissions'], '设置隔离 HOME 后核对权限')
  try {
    const file = lstatSync(resolve(home, '.config/dsh-cowork/itsaplan.env'))
    result(rows, 'permissions', file.isFile() && (file.mode & 0o7777) === 0o600, '检查普通文件和 0600 权限')
  } catch (error) {
    if (error.code === 'ENOENT') skip(rows, ['permissions'], '未使用本地文件时可通过环境注入')
    else record(rows, 'permissions', 'fail', '检查权限元数据是否可读')
  }
}

// Accept only the two projected fields. Never execute the header or ingest
// full image inspection objects, which can contain environment variables.
function readImages(file) {
  if (basename(file).endsWith('.env')) throw new Error('images')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new Error('images')
  const [header, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/u)
  if (!header.startsWith(IMAGE_COMMAND + ' ')) throw new Error('images')
  return lines.map((line) => {
    const match = /^(\[[^\]]*\]) (\[[^\]]*\])$/u.exec(line)
    if (!match) throw new Error('images')
    const tags = JSON.parse(match[1])
    const digests = JSON.parse(match[2])
    if (![...tags, ...digests].every((value) => typeof value === 'string')) throw new Error('images')
    return { tags, digests }
  })
}

function checkImages(rows, root, images, services) {
  if (!images) return skip(rows, ['images'], '在部署机运行 ' + IMAGE_COMMAND + ' <镜像列表>，首行写命令后用 --images 提供文件')
  let entries
  try {
    entries = readImages(resolve(root, images))
  } catch {
    return record(rows, 'images', 'fail', '核对命令首行及每行的 RepoTags 和 RepoDigests')
  }
  for (const { service, repository, tag, digest } of services) {
    const matches = entries.filter((entry) => entry.tags.includes(repository + ':' + tag))
    result(rows, 'image.' + service, matches.length === 1 && matches[0].digests.includes(repository + '@' + digest),
      '核对镜像标签、仓库及摘要')
  }
}

function checkGit(rows, root, key, home) {
  const file = '.plan/' + key + '.lock.json'
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, HOME: home, GIT_OPTIONAL_LOCKS: '0' },
  }).trim()
  try {
    const branch = git('branch', '--show-current')
    result(rows, 'branch', parseBranch(branch)?.key === key,
      '切换到对应 Plan 的分支')
    result(rows, 'tracked', git('ls-files', '--', file) === file, '检查快照是否已纳入版本控制')
    result(rows, 'changes', git('status', '--porcelain=v1', '--untracked-files=all', '--', file) === '', '核对未提交的快照变更')
  } catch {
    record(rows, 'git', 'fail', '检查当前目录的 Git 状态')
  }
}

function checkSnapshot(rows, root, key) {
  try {
    const file = resolve(root, '.plan', key + '.lock.json')
    if (!lstatSync(resolve(root, '.plan')).isDirectory() || !lstatSync(file).isFile()) throw new Error('snapshot')
    const checked = validateFile(file, root)
    if (!checked.result?.ok) throw new Error('snapshot')
    record(rows, 'snapshot', 'ok', '无需处理')
    return checked.parsed
  } catch {
    record(rows, 'snapshot', 'fail', '核对快照文件、结构、路径和校验和')
    return null
  }
}

function countRows(rows, db, check, query, next, ...args) {
  try {
    const { count } = db.prepare(query).get(...args)
    record(rows, check, count ? 'warn' : 'ok', count ? next : '无需处理', { count })
  } catch {
    record(rows, check, 'fail', '核对库结构和读取权限')
  }
}

function checkQueues(rows, db, version, now) {
  if (version < 5) skip(rows, ['syncQueue', 'syncRun'], '此版本尚无同步表，核对升级计划')
  else {
    countRows(rows, db, 'syncQueue', 'SELECT count(*) AS count FROM sync_state WHERE pending_value IS NOT NULL', '核对待确认的同步字段')
    countRows(rows, db, 'syncRun', 'SELECT count(*) AS count FROM sync_run', '核对未结束的同步运行')
  }
  countRows(rows, db, 'mergeIntents', 'SELECT count(*) AS count FROM merge_intents', '核对未完成的合并意图')
  checkExpiredLeases(rows, db, now)
}

function checkExpiredLeases(rows, db, now) {
  try {
    const active = db.prepare('SELECT expires_at FROM leases WHERE released_at IS NULL').all()
    const count = active.filter((lease) => isLeaseExpired(lease, now.toISOString())).length
    record(rows, 'expiredLeases', count ? 'warn' : 'ok', count ? '核对过期租约' : '无需处理', { count })
  } catch {
    record(rows, 'expiredLeases', 'fail', '核对库结构和读取权限')
  }
}

function checkStore(rows, root, key, snapshot, clock) {
  const path = runtimeDbPath(root, key, null, () => root)
  let db
  try {
    if (!lstatSync(path).isFile() || !lstatSync(resolve(root, '.dsh-cowork')).isDirectory() ||
        !lstatSync(resolve(root, '.dsh-cowork/plan')).isDirectory()) throw new Error('store')
    db = openCurrentReadOnlyStore(path)
    const version = db.pragma('user_version', { simple: true })
    record(rows, 'store', version === STORE_SCHEMA_VERSION ? 'ok' : 'warn',
      version === STORE_SCHEMA_VERSION ? '无需处理' : '核对旧版库升级计划', { version })
    checkQueues(rows, db, version, clock())
  } catch {
    record(rows, 'store', 'fail', '检查隔离库是否存在、可读且版本受支持')
    skip(rows, ['syncQueue', 'syncRun', 'mergeIntents', 'expiredLeases', 'index'], '先确认本地库可读')
    return
  } finally {
    db?.close()
  }
  if (!snapshot) return skip(rows, ['index'], '先验证快照')
  result(rows, 'index', verifyStore(snapshot, path, { clock }).status === 'ok', '运行 index 检查快照与事件链')
}

function matchesById(list, id) {
  return Array.isArray(list) ? list.filter((item) => item?.id === id) : []
}

function byId(list, id) {
  const matches = matchesById(list, id)
  return matches.length === 1 ? matches[0] : null
}

function checkColumns(rows, setup, { project, columns }) {
  for (const [name, column] of Object.entries(columns)) {
    const actual = byId(setup?.columns, column.id)
    result(rows, 'column.' + name, actual?.projectId === project.id && actual.name === column.name &&
      actual.stateType === COLUMN_STATE_TYPES[name], '核对列的归属、名称和状态类型')
  }
}

function checkFields(rows, setup, { fields, issueTypeId, options }, diagnostics) {
  for (const [name, id] of Object.entries(fields)) {
    const field = byId(setup?.customFields, id)
    result(rows, 'field.' + name, field?.name === name && field.fieldType === FIELD_TYPES[name] &&
      (field.issueTypeId === null || field.issueTypeId === issueTypeId), '核对字段名称、类型和适用范围')
    if (options[name]) checkOptions(rows, name, field?.options, options[name], diagnostics)
  }
}

function checkDefinitions(rows, setup, mapping, diagnostics) {
  const { project, issueTypeId } = mapping
  result(rows, 'project', setup.project?.id === project.id && setup.project.key === project.key, '核对项目标识')
  const type = byId(setup.issueTypes, issueTypeId)
  result(rows, 'issueType', type?.projectId === project.id && type.name === 'Task', '核对 Task 类型及所属项目')
  checkColumns(rows, setup, mapping)
  checkFields(rows, setup, mapping, diagnostics)
}

const SENSITIVITY_LABELS = { low: '低', high: '高' }

function checkOptions(rows, group, options, expected, diagnostics) {
  for (const [name, id] of Object.entries(expected)) {
    const matches = matchesById(options, id)
    const label = group === 'sensitivity' ? SENSITIVITY_LABELS[name] : name
    const nameMatches = matches.length === 1 && matches[0].value === label
    const check = 'option.' + group + '.' + name
    result(rows, check, nameMatches, '核对选项标识及名称')
    if (diagnostics) {
      const match = ['missing', 'unique'][matches.length] ?? 'duplicate'
      diagnostics.options[check] = { match, nameMatches }
    }
  }
}

async function remoteRead(rows, names, request) {
  try {
    const data = await request()
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('response')
    return data
  } catch (error) {
    if (error?.status === 403) skip(rows, names, '当前账号无读取权限，核对授权范围')
    else for (const name of names) record(rows, name, 'fail', '核对服务可用性及映射')
    return null
  }
}

function checkIdentity(rows, me, mapping) {
  const user = me.user
  if (['admin', 'god'].includes(user.role) || user.isAdmin === true) record(rows, 'administrator', 'fail', '使用普通只读账号')
  else if (user.role === 'user' || user.isAdmin === false) record(rows, 'administrator', 'ok', '无需处理')
  else skip(rows, ['administrator'], '服务未提供管理员身份，核对账号权限')
  result(rows, 'approver', user.id !== mapping.approverUserId, '使用非批准人账号')
  if (typeof me.version === 'string') result(rows, 'version', me.version === VERSION, '核对服务版本 2.1.0')
  else skip(rows, ['version'], '服务未提供版本，核对部署记录')
}

async function connect(rows, io, mapping) {
  const started = performance.now()
  let client
  let me
  try {
    client = createItsaPlanClient({ env: io.env, singleAttempt: true, inbox: true })
    me = await client.getCurrentUser()
  } catch (error) {
    const reached = typeof error?.status === 'number'
    result(rows, 'connection', reached, '核对连接地址及网络', { latencyMs: Math.round(performance.now() - started) })
    record(rows, 'authentication', 'fail', '核对凭据设置及访问权限')
    return null
  }
  record(rows, 'connection', 'ok', '无需处理', { latencyMs: Math.round(performance.now() - started) })
  const authenticated = me?.authenticated === true && typeof me.user?.id === 'string' && me.user.id.length > 0
  result(rows, 'authentication', authenticated, '核对当前登录身份')
  if (!authenticated) return null
  checkIdentity(rows, me, mapping)
  return client
}

function belongsToProject(initiative, project) {
  return Array.isArray(initiative.projects) &&
    initiative.projects.some((entry) => entry?.id === project.id && entry.key === project.key)
}

async function checkBoard(rows, client, mapping, plan, diagnostics) {
  const setup = await remoteRead(rows, ['project', 'columns', 'issueType', 'fields', 'options'],
    () => client.getProject(mapping.project.key))
  if (setup !== null) checkDefinitions(rows, setup, mapping, diagnostics)
  const initiative = await remoteRead(rows, ['initiative'], () => client.getInitiative(plan.initiativeId))
  if (initiative !== null) {
    result(rows, 'initiative', initiative.id === plan.initiativeId && !!initiative.title &&
      belongsToProject(initiative, mapping.project),
    '核对 Initiative 标识及可见项目')
  }
  const document = await remoteRead(rows, ['document'], () => client.getDocument(plan.documentId))
  if (document !== null) {
    result(rows, 'document', document.id === plan.documentId && document.projectId === mapping.project.id &&
      !!document.title && document.archivedAt == null, '核对文档归属及归档状态')
  }
}

function taskLabel(key) {
  return /^[A-Z][A-Z0-9_]*-\d+$/u.test(key) ? key : '已隐藏'
}

function diffDetails(diff) {
  return {
    added: diff.added.map(taskLabel),
    removed: diff.removed.map(taskLabel),
    changedTasks: diff.changedTasks.map(({ key, fields }) => ({ key: taskLabel(key), fields })),
    planFields: diff.planFields,
  }
}

function taskApprovalProblems(board, snapshot) {
  const problems = new Map(board.approvalProblems.map(({ key, status }) => [key, status]))
  const approved = new Set(snapshot.tasks.filter((task) => task.approval?.decision === 'approved').map((task) => task.key))
  for (const task of board.snapshot.tasks) {
    if (task.finish || problems.has(task.key)) continue
    if (task.approval?.decision === 'rejected') problems.set(task.key, 'withdrawn')
    else if (!task.approval && approved.has(task.key)) problems.set(task.key, 'invalidated')
  }
  return [...problems].map(([key, status]) => ({ key: taskLabel(key), status }))
}

function checkApprovals(rows, board, snapshot) {
  const tasks = taskApprovalProblems(board, snapshot)
  const plan = board.snapshot.approval?.decision === 'approved'
  result(rows, 'approvals', plan && tasks.length === 0, '核对计划批准及需重新批准的任务', { plan, tasks })
}

function comparisonFailure(rows, reason, next) {
  record(rows, 'comparison', 'fail', next, { reason })
  skip(rows, ['approvals'], '先确认看板数据完整')
}

async function readComparison(rows, client, mapping, plan, existing, root, clock) {
  try {
    return await readBoardStable(client, mapping, plan, existing, clock().toISOString(), root)
  } catch (error) {
    if (error?.status === 403) skip(rows, ['comparison', 'approvals'], '当前账号无读取权限，核对授权范围')
    else comparisonFailure(rows, 'read_or_protocol_error', '核对服务可用性及响应格式')
    return null
  }
}

async function compareBoard(rows, client, mapping, plan, snapshot, root, io) {
  if (!snapshot) return skip(rows, ['comparison', 'approvals'], '先验证本地快照')
  const existing = { exists: true, snapshot }
  const board = await readComparison(rows, client, mapping, plan, existing, root, io.clock)
  if (!board) return
  if (board.staleError) return comparisonFailure(rows, 'unstable_board', '核对两次读取的一致性')
  const errors = board.issues.filter(({ severity }) => severity === 'error')
  if (errors.length) {
    if (io.doctorDiagnostics) {
      for (const { code } of errors) {
        const counts = io.doctorDiagnostics.boardErrors
        counts[code] = (counts[code] ?? 0) + 1
      }
    }
    return comparisonFailure(rows, 'invalid_board', '核对看板数据完整性及快照约束')
  }
  const diff = snapshotDiff(existing, board.snapshot)
  result(rows, 'comparison', !diff.changed, '核对快照与看板的差异', diffDetails(diff))
  checkApprovals(rows, board, snapshot)
}

function describe(row) {
  const extra = row.changedTasks ? diffDetails(row) : row.tasks ? { plan: row.plan, tasks: row.tasks } : null
  const detail = extra ? JSON.stringify(extra) : row.count ?? row.version ?? row.latencyMs ?? ''
  return [row.check, row.status, row.next, detail].join(' ')
}

function output(io, json, rows, configurationError) {
  const skipped = rows.filter((row) => row.status === 'skip').length
  const text = json ? JSON.stringify({ checks: rows, skipped }) :
    [...rows.map(describe),
      '未检查 ' + skipped + ' 项'].join('\n')
  io.stdout.write(text + '\n')
  if (configurationError) return 2
  return rows.some((row) => row.status === 'fail') ? 1 : 0
}

async function checkRemote(rows, parsed, io, mapping, plan, snapshot, root) {
  if (parsed.offline || !plan) return skip(rows, REMOTE, parsed.offline ? '离线模式' : '先修复映射与登记')
  const client = await connect(rows, io, mapping)
  if (!client) return skip(rows, REMOTE.slice(2), '先完成身份验证')
  await checkBoard(rows, client, mapping, plan, io.doctorDiagnostics)
  await compareBoard(rows, client, mapping, { ...plan, key: parsed.key }, snapshot, root, io)
}

export async function runDoctor(root, parsed, io) {
  const rows = []
  const loaded = loadMapping()
  const mapping = loaded.value
  const plan = loaded.ok && Object.hasOwn(mapping.plans, parsed.key) ? mapping.plans[parsed.key] : null
  result(rows, 'mapping', loaded.ok, '核对 mapping.json')
  result(rows, 'registration', plan !== null, '核对 Plan 登记')
  const configured = Boolean(io.env.ITSAPLAN_API_KEY)
  record(rows, 'credential', configured ? 'ok' : 'warn', configured ? '已设置' : '未设置，联网前注入只读凭据')
  checkPermissions(rows, io.env.HOME)
  checkGit(rows, root, parsed.key, io.env.HOME)
  const snapshot = checkSnapshot(rows, root, parsed.key)
  checkStore(rows, root, parsed.key, snapshot, io.clock)
  if (loaded.ok) checkImages(rows, root, parsed.images, mapping.image.services)
  else skip(rows, ['images'], '先验证映射')
  await checkRemote(rows, parsed, io, mapping, plan, snapshot, root)
  return output(io, parsed.json, rows, !plan)
}
