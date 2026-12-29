import { createHash, randomBytes } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { Writable } from 'node:stream'
import { createItsaPlanClient, ItsaPlanError } from './client.mjs'
import { loadMapping } from './mapping.mjs'
import { isArchivedIssue } from './sync-validation.mjs'
import { runtimeDbPath } from '../plan/cli-write.mjs'
import { canonicalJson } from '../plan/snapshot.mjs'
import { APPROVE_LINE, WITHDRAW_LINE } from './approval.mjs'
import { readInbox, issueCursor, acknowledge } from './inbox-state.mjs'

const MAX_BODY = 500
const MAX_ITEMS = 10_000
const MAX_ISSUES = 500
const MAX_BYTES = 8 * 1024 * 1024
const SOURCE_TYPES = new Set(['issue', 'initiative', 'document'])
const INVALID = 'inbox 评论数据或读取范围不完整'
const MISSING_METADATA = 'Initiative 评论缺少回复或编辑信息，无法签发游标'

function check(valid) {
  if (!valid) throw new Error(INVALID)
}

function identifier(value) {
  return Number.isSafeInteger(value) && value > 0 ||
    typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value)
}

function safe(value, sensitive) {
  check(typeof value === 'string')
  if (sensitive && value.includes(sensitive)) return '[已隐藏]'
  if (/\b(?:bearer\s+|(?:api[_-]?key|password|token)\s*[:=])/iu.test(value)) return '[已隐藏]'
  return value
}

function terminal(value) {
  return stripVTControlCharacters(String(value)).replace(/\r\n?/gu, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => c === '\n' ? c : '')
    .replaceAll('\n', '\n    ')
}

function approval(body) {
  const first = body.trim().split(/\r\n?|\n/u, 1)[0]
  if (first === APPROVE_LINE || first === WITHDRAW_LINE || /^批准 [0-9a-f]{12}$/u.test(first)) return first
  return null
}

function display(source, entry, options) {
  const body = safe(entry.body, options.sensitive)
  const chars = Array.from(body)
  return {
    type: source.type, sourceId: source.id, title: safe(source.title, options.sensitive),
    id: entry.id, parentId: entry.parentId ?? null, time: entry.editedAt ?? entry.createdAt,
    number: source.number ? safe(source.number, options.sensitive) : null,
    author: safe(entry.authorName ?? entry.author, options.sensitive),
    metadataUnknown: entry.metadataUnknown === true, edited: entry.metadataUnknown ? null : entry.editedAt != null,
    approval: entry.author === options.approver ? approval(body) : null,
    body: chars.slice(0, MAX_BODY).join(''), truncated: chars.length > MAX_BODY,
  }
}

function identity(source, entry) {
  const key = JSON.stringify([source.type, source.id, entry.id])
  const version = JSON.stringify([key, entry.revision ?? null, entry.createdAt, entry.editedAt ?? null,
    entry.parentId ?? null, entry.author, entry.body])
  return { key, digest: createHash('sha256').update(version).digest('hex') }
}

function validateEntry(entry) {
  check(identifier(entry.id) && identifier(entry.author))
  check(entry.parentId == null || identifier(entry.parentId))
  check(entry.revision == null || identifier(entry.revision))
  check(typeof entry.body === 'string' && typeof entry.createdAt === 'string')
  check(Number.isFinite(Date.parse(entry.createdAt)))
  check(entry.editedAt == null || Number.isFinite(Date.parse(entry.editedAt)))
}

function checkReplies(comments) {
  const ids = new Set(comments.map((entry) => entry.id))
  for (const entry of comments) {
    if (entry.parentId == null) continue
    check(ids.has(entry.parentId) && entry.parentId !== entry.id)
  }
}

function collectSource(source, options, confirmed, seen, items) {
  check(SOURCE_TYPES.has(source.type) && identifier(source.id) && Array.isArray(source.comments))
  checkReplies(source.comments)
  for (const entry of source.comments) {
    validateEntry(entry)
    if (!options.all && entry.metadataUnknown) throw new Error(MISSING_METADATA)
    const { key, digest } = identity(source, entry)
    if (seen.has(key)) {
      check(seen.get(key) === digest)
      continue
    }
    seen.set(key, digest)
    if (entry.author !== options.scope.actor && !confirmed.has(digest)) {
      items.push({ digest, item: display(source, entry, options) })
    }
  }
}

function collect(options, confirmed) {
  const seen = new Map()
  const items = []
  const sources = new Set()
  for (const source of options.sources) {
    collectSource(source, options, confirmed, seen, items)
    sources.add(JSON.stringify([source.type, source.id]))
  }
  check(sources.has(JSON.stringify(['initiative', options.scope.initiative])))
  check(sources.has(JSON.stringify(['document', options.scope.document])))
  return items.sort((a, b) => Date.parse(a.item.time) - Date.parse(b.item.time) ||
    a.item.type.localeCompare(b.item.type) || String(a.item.sourceId).localeCompare(String(b.item.sourceId)) ||
    String(a.item.id).localeCompare(String(b.item.id)))
}

function textItem(item) {
  const fields = [item.type, item.number ?? item.sourceId, item.title, item.time, item.author, '#' + item.id]
  if (item.metadataUnknown) fields.push('回复及编辑信息未知')
  if (item.parentId !== null) fields.push('回复 #' + item.parentId)
  if (item.edited) fields.push('已编辑')
  if (item.approval) fields.push(item.approval)
  return '  ' + fields.map(terminal).join(' ') + '\n    ' + terminal(item.body) + (item.truncated ? ' [已截断]' : '')
}

function render(items, cursor, json) {
  if (json) return JSON.stringify({ untrusted: true, count: items.length, items, cursor }) + '\n'
  return [`评论 ${items.length} 条`, ...items.map(textItem), cursor ? `游标 ${cursor}` : '全量只读，无确认游标'].join('\n') + '\n'
}

// The reader must prove its complete, bounded scan before passing normalized sources here.
// write resolves only after the output stream has finished accepting the whole batch.
export async function runInbox(options) {
  const { path, scope, all, ack, write, json, sources } = options
  if (ack !== undefined) {
    check(!all)
    acknowledge(path, scope, ack)
    return
  }
  check(options.complete === true && Array.isArray(sources) && sources.length <= MAX_ITEMS)
  check(sources.reduce((sum, s) => sum + s.comments.length, 0) <= MAX_ITEMS)
  check(Buffer.byteLength(JSON.stringify(sources)) <= MAX_BYTES)
  const initial = readInbox(path, scope)
  const items = collect(options, new Set(all ? [] : initial.confirmed))
  const cursor = all ? null : randomBytes(32).toString('hex')
  const output = render(items.map(({ item }) => item), cursor, json)
  check(!options.sensitive || !output.includes(options.sensitive))
  await write(output)
  if (!all) issueCursor(path, scope, initial, cursor, items.map(({ digest }) => digest))
}

function sourceInfo(value, id, type) {
  check(value?.id === id && typeof value.title === 'string')
  return { type, id, title: value.title, comments: [] }
}

function belongsToSource(item, source) {
  if (source.type === 'initiative') {
    if (item.source === 'issue') return false
    check(item.source === 'initiative' && item.issueId === null)
  } else {
    check(item.issueId === source.id)
    check(Object.hasOwn(item, 'replyToId') && Object.hasOwn(item, 'editedAt'))
  }
  return true
}

function feedComments(items, source) {
  const comments = []
  for (const item of items) {
    check(item?.kind === 'activity' || item?.kind === 'comment')
    if (!belongsToSource(item, source)) continue
    if (item.kind !== 'comment') continue
    const metadataUnknown = !Object.hasOwn(item, 'replyToId') || !Object.hasOwn(item, 'editedAt')
    comments.push({
      id: item.id, body: item.body, createdAt: item.createdAt, author: item.actorUserId,
      authorName: item.actorName, parentId: item.replyToId, editedAt: item.editedAt, metadataUnknown,
    })
  }
  return comments
}

function documentComments(items, id) {
  check(Array.isArray(items))
  return items.map((item) => {
    check(item?.documentId === id && Object.hasOwn(item, 'parentId') && typeof item.updatedAt === 'string')
    return {
      id: item.id, body: item.body, createdAt: item.createdAt, author: item.authorId,
      authorName: item.authorName, parentId: item.parentId,
      editedAt: item.updatedAt === item.createdAt ? null : item.updatedAt,
    }
  })
}

function checkInitiative(issue, id) {
  check(issue.initiativeId === undefined || issue.initiativeId === id)
  check(issue.initiative === undefined || issue.initiative?.id === id)
  check(issue.initiativeId !== undefined || issue.initiative !== undefined)
}

function validateIssue(summary, issue, scope, mapping) {
  check(issue?.id === summary.id && summary.projectId === mapping.project.id && issue.projectId === summary.projectId)
  check(summary.initiativeId === scope.initiative && typeof summary.archived === 'boolean')
  checkInitiative(issue, scope.initiative)
  check(issue.archived === undefined || issue.archived === summary.archived)
  check(isArchivedIssue(issue, mapping) === isArchivedIssue(summary, mapping))
}

async function readIssue(client, summary, scope, mapping) {
  const issue = await client.getIssue(summary.id)
  validateIssue(summary, issue, scope, mapping)
  if (isArchivedIssue(issue, mapping)) return null
  const source = sourceInfo(summary, summary.id, 'issue')
  source.number = summary.identifier
  source.comments = feedComments(await client.getIssueFeed(summary.id), source)
  return source
}

// Initiative mirrors omit reply and edit metadata. Match their IDs against the
// complete issue feeds before filtering by author or previously read versions.
function checkMirrors(feed, issues) {
  for (const item of feed) {
    if (item.source !== 'issue' || item.kind !== 'comment') continue
    check(identifier(item.id) && issues.has(item.issueId))
    const comments = issues.get(item.issueId)
    if (comments !== null) check(comments.has(item.id))
  }
}

async function scan(client, scope, mapping) {
  const initiative = sourceInfo(await client.getInitiative(scope.initiative), scope.initiative, 'initiative')
  const document = sourceInfo(await client.getDocument(scope.document), scope.document, 'document')
  const feed = await client.getInitiativeFeed(scope.initiative)
  initiative.comments = feedComments(feed, initiative)
  document.comments = documentComments(await client.listDocumentComments(scope.document), scope.document)
  const issues = await client.listIssues(scope.project, {
    initiativeId: scope.initiative, includeArchived: true, sort: 'created', dir: 'asc',
  })
  check(issues.length <= MAX_ISSUES)
  const sources = [initiative, document]
  const seen = new Map()
  for (const issue of issues) {
    check(Number.isSafeInteger(issue?.id) && issue.id > 0 && !seen.has(issue.id))
    const source = await readIssue(client, issue, scope, mapping)
    seen.set(issue.id, source === null ? null : new Set(source.comments.map((item) => item.id)))
    if (source !== null) sources.push(source)
  }
  checkMirrors(feed, seen)
  return sources
}

async function readScope(client, key, mapping) {
  const me = await client.getCurrentUser()
  if (me?.authenticated !== true || !identifier(me.user?.id)) {
    throw new ItsaPlanError('无法确认当前身份', { code: 'auth' })
  }
  const plan = mapping.plans[key]
  return { key, actor: me.user.id, project: mapping.project.key, initiative: plan.initiativeId, document: plan.documentId }
}

async function readSources(client, scope, mapping) {
  const first = await scan(client, scope, mapping)
  const second = await scan(client, scope, mapping)
  check(canonicalJson(first) === canonicalJson(second))
  const current = await readScope(client, scope.key, mapping)
  check(current.actor === scope.actor)
  return second
}

function writeOutput(stream, text) {
  if (!(stream instanceof Writable)) return stream.write(text)
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => error ? reject(error) : resolve())
  })
}

function isInvalidData(error) {
  return error?.message === INVALID || error?.message === 'inbox 状态或游标无效' ||
    ['protocol', 'pagination_cursor', 'too_large', 'bad_json'].includes(error?.code)
}

function reportFailure(error, io, displayed) {
  if (error?.message === MISSING_METADATA) {
    io.stderr.write(MISSING_METADATA + '\n')
    return 1
  }
  const invalid = isInvalidData(error)
  const message = invalid ? 'inbox 数据、范围或游标无效，未推进已读位置' : 'inbox 网络、认证或本地操作失败'
  io.stderr.write(message + (displayed ? '，刚显示的游标无效' : '') + '\n')
  return invalid ? 1 : 2
}

export async function runInboxCli(root, parsed, io) {
  let displayed = false
  try {
    const { ok, value: mapping } = loadMapping()
    check(ok && Object.hasOwn(mapping.plans, parsed.key))
    const client = createItsaPlanClient({ env: io.env, inbox: true, singleAttempt: true })
    const scope = await readScope(client, parsed.key, mapping)
    // Never follow Git's common directory from a linked worktree to a different store.
    const path = runtimeDbPath(root, parsed.key, null, () => root)
    const sources = parsed.ack === undefined ? await readSources(client, scope, mapping) : []
    await runInbox({
      ...parsed, path, scope, sources, complete: true, approver: mapping.approverUserId,
      sensitive: io.env.ITSAPLAN_API_KEY,
      write: async (text) => {
        await writeOutput(io.stdout, text)
        displayed = !parsed.all
      },
    })
    return 0
  } catch (error) {
    return reportFailure(error, io, displayed)
  }
}
