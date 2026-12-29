/** Deterministic browser-lane project fixtures. */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { makeSeedProject, makeSeedRequest, makeTopicFixture } from '../support/inbox-fixtures.mjs'

const { buildActivityEvent, decisionProposedActivity } = await import('../../src/store/activity.ts')

/** First durable user message in the primary browser session. */
export const BROWSER_GREETING = '浏览器 lane 开始会话'

/** Give Plan a runtime sample before its first snapshot enrichment. */
export async function configurePlanRuntimeFixture(page) {
  await page.route('**/api/cowork/runtime*', async (route) => {
    const response = await route.fetch()
    const runtime = await response.json()
    await route.fulfill({ response, json: {
      ...runtime, maxContext: { topicId: 'fixture-observe-topic', tokens: 24_000, window: 32_000 },
    } })
  })
}

/** Stable ids and copy for the plan-panel browser scenarios. */
export const BROWSER_PLAN = Object.freeze({
  planId: 'plan-browser',
  goal: '浏览器 lane 计划',
  blockerInbox: 'I-plan-blocker',
  alertInbox: 'I-plan-alert',
  patchApplyInbox: 'I-plan-patch-apply',
  patchRejectInbox: 'I-plan-patch-reject',
})

/** The project id the host plan runtime derives from one repository path. */
export function planProjectId(repoPath) {
  return `plan-${createHash('sha256').update(repoPath).digest('hex').slice(0, 12)}`
}

/** Topics the browser scenarios address by stable id. */
export const BROWSER_TOPICS = Object.freeze({
  blocked: 'session-browser-blocked',
  running: 'session-browser-running',
  idle: 'session-browser-idle',
  resolved: 'session-browser-resolved',
  inbox: 'session-browser-inbox',
  authDeny: 'session-browser-auth-deny',
  authAllow: 'session-browser-auth-allow',
  archive: 'session-browser-archive',
  refresh: 'session-browser-refresh',
  actor: 'session-browser-actor',
})

/** The seeded work item the browser scenarios open by stable id. */
export const BROWSER_ARTIFACT = 'artifact-browser-fixture'

/** Asia/Shanghai offset matching the browser lane's `timezoneId`. */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/**
 * Noon of the previous day in the browser lane's Asia/Shanghai timezone, as an
 * ISO instant. A fixed 24–26 hour offset would fall on the day before yesterday
 * when the local Shanghai time is shortly after midnight.
 */
function shanghaiYesterdayNoon(now) {
  const wall = new Date(now.getTime() + SHANGHAI_OFFSET_MS)
  const noonUtc = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() - 1, 12)
  return new Date(noonUtc - SHANGHAI_OFFSET_MS).toISOString()
}

/**
 * An instant shortly before the start of the browser lane's current
 * Asia/Shanghai day, as an ISO instant. The plan gantt window is the span of
 * the fixture bars: a done bar starting before local midnight plus the active
 * bars ending after `now` makes the window cross a day boundary at every
 * wall-clock time, so the day formatter is exercised no matter when the lane
 * runs (it used to be covered only near midnight).
 */
function shanghaiBeforeMidnight(now) {
  const wall = new Date(now.getTime() + SHANGHAI_OFFSET_MS)
  const dayStartUtc = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate())
  return new Date(dayStartUtc - SHANGHAI_OFFSET_MS - 16 * 60_000).toISOString()
}
/** The seeded project id `makeSeedProject` writes by default. */
const BROWSER_PROJECT_ID = 'p'
/** The seeded spec the work-item viewer opens. */
export const BROWSER_SPEC_PATH = 'docs/browser-spec.md'
/** The seeded spec content; line numbers in the scenario refer to this text. */
export const BROWSER_SPEC = [
  '# 浏览器交付物',
  '',
  '第一段：逐行批注。',
  '第二段：模型与用户共享的版本。',
  '第三段：刷新后批注仍在。',
].join('\n')

/**
 * Work-item documents seeded into the plan project for the document journeys.
 * W1 is the annotated board design (T4), W2 the diagram flow (T6) and W3 a
 * manual acceptance note; the decision and old documents already exist.
 */
const BOARD_DOC_TEXT = [
  '# 列表视图设计方案',
  '',
  '列表视图把 Feature 分组，按任务号排序，让用户一眼看清哪些任务在跑、哪些在等依赖。',
  '',
  '## 目标',
  '',
  '- 默认展示当前计划，不额外选择',
  '- 完成数、活跃时间与 token 都从投影计算',
  '- 窄面板只留任务号、标题、状态与活跃耗时',
  '',
  '## 数据来源',
  '',
  '面板只认本地投影，不另造一份演示数据：',
  '',
  '```ts',
  'const projection = await store.snapshot()',
  'const view = planViewData(projection, planId, now)',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[投影] --> B[列表]',
  '```',
  '',
  '## 列与口径',
  '',
  '| 列 | 来源 | 说明 |',
  '| :--- | :---: | ---: |',
  '| 状态 | task.status | 与 Chip 色调一致 |',
  '| 会话 | assignment.sessionId | 已释放的取最近一条 |',
  '| 活跃 | observePlan | 扣除宿主睡眠 |',
  '| token | assignment.tokensAtEnd | 本任务用量 |',
  '',
  '## 交互',
  '',
  '1. 点击「列表」标签进入列表视图',
  '2. 有工作项的任务行显示「打开文档」',
  '3. 点击后在右侧栏打开独立标签',
  '',
  '## 格式补充',
  '',
  '- 内联 `code`、**粗体**、*斜体* 与 ~~删除线~~',
  '- 安全链接 [设计稿](https://example.com/board "设计稿") 与不安全链接 [旧稿](javascript:alert(1))',
  '- 图稿 [流程图](docs/p6-runtime-flow.mmd) 与图片 ![列表示意](docs/p6-board.png)',
  '- 任务清单：',
  '',
  '  - [x] 口径已确认',
  '  - [ ] 等待评审',
  '',
  '1. 先读投影',
  '2. 再画列表',
  '',
  '- [ ] 独立待办',
  '- [x] 独立完成',
  '',
  '---',
  '',
  '## 待确认',
  '',
  '收件箱标题要不要带来源计划的名称？演示里带与不带都能过。',
  '',
  '> 先按不带名称实现，等真宿主接入后再定。',
  '',
].join('\n')

const DIAGRAM_DOC_TEXT = [
  'flowchart TD',
  '  A[用户操作] --> B[面板命令]',
  '  B --> C{校验}',
  '  C -->|通过| D[追加事件]',
  '  D --> F[投影折叠]',
].join('\n')

const NOTES_DOC_TEXT = [
  '# 收件箱验收记录',
  '',
  '- 统一收件箱的三种来源已接入',
  '- 窄栏只保留任务号、标题、状态',
  '- 待确认：列表里是否显示来源计划',
  '',
].join('\n')

/** A 1x1 PNG used as the seeded comment attachment. */
export const BROWSER_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** Build a TextAnchor from one quote that occurs in the document text. */
function browserTextAnchor(text, quote, revision) {
  const start = text.indexOf(quote)
  if (start < 0) throw new Error(`browser document fixture quote not found: ${quote}`)
  const lineAt = (end) => {
    let count = 1
    for (let index = 0; index < end; index += 1) {
      if (text[index] === '\n') count += 1
    }
    return count
  }
  return {
    quote,
    prefix: text.slice(Math.max(0, start - 32), start),
    suffix: text.slice(start + quote.length, start + quote.length + 32),
    startLine: lineAt(start),
    endLine: lineAt(start + quote.length - 1),
    revision,
  }
}

/** Request ids the browser scenarios address by stable id. */
export const BROWSER_REQUESTS = Object.freeze({
  reviewReturn: 'req-browser-review-return',
  reviewPass: 'req-browser-review-pass',
  authDeny: 'req-browser-auth-deny',
  authAllow: 'req-browser-auth-allow',
  questionSkip: 'req-browser-question-skip',
  questionSubmit: 'req-browser-question-submit',
  questionMulti: 'req-browser-question-multi',
  planRevise: 'req-browser-plan-revise',
  planApprove: 'req-browser-plan-approve',
  error: 'req-browser-error',
  refresh: 'req-browser-refresh',
  actor: 'req-browser-actor',
})

const REVIEW_PAYLOAD = {
  purpose: '浏览器 lane 要验证用户评审卡的通过和退回路径。',
  changedPaths: ['src/client/panel.tsx', 'src/client/inbox.tsx'],
  verification: [{ command: 'npm run check:repo-rules', exitCode: 0, evidence: 'check-invariants: ok' }],
}

const AUTH_PAYLOAD = {
  summary: '允许浏览器 lane 在临时 fixture 仓库里写入证据。',
  command: 'echo browser-fixture',
}

const QUESTION_PAYLOAD = {
  questions: [
    {
      id: 'q1',
      prompt: '第一题：选择发布节奏',
      mode: 'single',
      options: [
        { id: 'o1', label: '立即发布', recommended: true },
        { id: 'o2', label: '下一轮发布' },
      ],
    },
    {
      id: 'q2',
      prompt: '第二题：补充说明',
      mode: 'single',
      allowText: true,
    },
  ],
}

const QUESTION_MULTI_PAYLOAD = {
  questions: [
    {
      id: 'qm1',
      prompt: '多选题：选择要纳入的范围',
      mode: 'multi',
      options: [
        { id: 'm1', label: '面板' },
        { id: 'm2', label: '收件箱' },
        { id: 'm3', label: '路由' },
      ],
    },
  ],
}

const PLAN_PAYLOAD = {
  planPath: 'docs/browser-plan.md',
  planTitle: '浏览器 lane 计划',
}

/**
 * Seed the primary browser fixture: four topic groups, eight actionable
 * requests (two per kind), one write-error request and one review-verdict note.
 */
export async function seedBrowserProject(repoPath, masterSessionId) {
  const now = new Date()
  const recent = now.toISOString()
  const idleAt = new Date(now.getTime() - 25 * 60 * 60_000).toISOString()
  const resolvedAt = new Date(now.getTime() - 30 * 60_000).toISOString()
  const makeTopic = makeTopicFixture()
  const topics = [
    makeTopic({
      topicId: BROWSER_TOPICS.blocked,
      title: '浏览器阻塞主题',
      status: 'active',
      blocked: true,
      blockedReason: 'handoff',
      blockedFromStatus: 'active',
      blockedAt: recent,
      digest: '等待主会话处理',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.running,
      title: '浏览器运行主题',
      status: 'active',
      digest: '正在执行浏览器 lane',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.idle,
      title: '浏览器空闲主题',
      status: 'idle',
      digest: '等待后续动作',
      updatedAt: idleAt,
      lastActiveAt: idleAt,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.inbox,
      title: '浏览器收件箱主题',
      status: 'active',
      digest: '承载四类请求 fixture',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.authDeny,
      title: '浏览器授权拒绝主题',
      status: 'active',
      blocked: true,
      blockedReason: 'authorization',
      blockedFromStatus: 'active',
      blockedAt: recent,
      authorization: {
        requestId: BROWSER_REQUESTS.authDeny,
        summary: AUTH_PAYLOAD.summary,
        requestedAt: recent,
      },
      digest: '等待用户拒绝授权',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.authAllow,
      title: '浏览器授权允许主题',
      status: 'active',
      blocked: true,
      blockedReason: 'authorization',
      blockedFromStatus: 'active',
      blockedAt: recent,
      authorization: {
        requestId: BROWSER_REQUESTS.authAllow,
        summary: AUTH_PAYLOAD.summary,
        requestedAt: recent,
      },
      digest: '等待用户允许授权',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.refresh,
      title: '浏览器刷新主题',
      status: 'active',
      blocked: true,
      blockedReason: 'authorization',
      blockedFromStatus: 'active',
      blockedAt: recent,
      authorization: {
        requestId: BROWSER_REQUESTS.refresh,
        summary: AUTH_PAYLOAD.summary,
        requestedAt: recent,
      },
      digest: '等待用户处理刷新请求',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.actor,
      title: '浏览器操作者主题',
      status: 'active',
      blocked: true,
      blockedReason: 'authorization',
      blockedFromStatus: 'active',
      blockedAt: recent,
      authorization: {
        requestId: BROWSER_REQUESTS.actor,
        summary: AUTH_PAYLOAD.summary,
        requestedAt: recent,
      },
      digest: '等待用户处理操作者请求',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.archive,
      title: '浏览器归档主题',
      status: 'active',
      digest: '带回滚前未合并的工作项',
      updatedAt: recent,
      lastActiveAt: recent,
    }),
    makeTopic({
      topicId: BROWSER_TOPICS.resolved,
      title: '浏览器已解决主题',
      status: 'resolved',
      digest: '已完成',
      updatedAt: resolvedAt,
      lastActiveAt: resolvedAt,
      resolvedAt,
      resolvedBy: 'user',
    }),
  ]
  const byId = new Map(topics.map(entry => [entry.topicId, entry]))
  const seed = makeSeedProject({ clock: () => now })
  // The archive journey needs a topic that still owns a reviewing work item;
  // the panel resolves it without a confirmation (H11). The record stays in the
  // index so the seam test and this fixture describe the same state.
  const reviewingWorkItem = {
    workItemId: 'wi-browser-archive',
    topicId: BROWSER_TOPICS.archive,
    path: join(repoPath, '.dsh-cowork', 'workitems', 'wi-browser-archive'),
    branch: 'cowork/wi-browser-archive',
    baseCommit: null,
    headCommit: null,
    status: 'reviewing',
    createdAt: recent,
    updatedAt: recent,
  }
  const store = await seed(repoPath, topics, { master: masterSessionId, workItems: [reviewingWorkItem] })
  const inboxTopic = byId.get(BROWSER_TOPICS.inbox) ?? topics[1]
  const seedRequest = makeSeedRequest({ now, topic: inboxTopic, projectId: 'browser-fixture' })
  const requestSpecs = [
    { id: BROWSER_REQUESTS.reviewReturn, kind: 'user-review', payload: REVIEW_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.reviewPass, kind: 'user-review', payload: REVIEW_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.authDeny, kind: 'authorization', payload: AUTH_PAYLOAD, topicId: BROWSER_TOPICS.authDeny },
    { id: BROWSER_REQUESTS.authAllow, kind: 'authorization', payload: AUTH_PAYLOAD, topicId: BROWSER_TOPICS.authAllow },
    { id: BROWSER_REQUESTS.questionSkip, kind: 'question', payload: QUESTION_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.questionSubmit, kind: 'question', payload: QUESTION_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.questionMulti, kind: 'question', payload: QUESTION_MULTI_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.planRevise, kind: 'plan', payload: PLAN_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.planApprove, kind: 'plan', payload: PLAN_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.error, kind: 'authorization', payload: AUTH_PAYLOAD, topicId: BROWSER_TOPICS.inbox },
    { id: BROWSER_REQUESTS.refresh, kind: 'authorization', payload: AUTH_PAYLOAD, topicId: BROWSER_TOPICS.refresh },
    { id: BROWSER_REQUESTS.actor, kind: 'authorization', payload: AUTH_PAYLOAD, topicId: BROWSER_TOPICS.actor },
  ]
  for (const spec of requestSpecs) {
    await seedRequest(repoPath, store, {
      requestId: spec.id,
      topic: byId.get(spec.topicId) ?? inboxTopic,
      kind: spec.kind,
      payload: spec.payload,
      summary: `浏览器 fixture：${spec.kind}`,
    })
  }
  await mkdir(join(repoPath, 'docs'), { recursive: true })
  await writeFile(join(repoPath, 'docs', 'browser-plan.md'), '# Browser lane plan\n\nFixture only.\n', 'utf8')
  await seedArtifact(repoPath, masterSessionId)
  // The two notifications must not tie with the request rows on `now`: their
  // event ids are random UUIDs, so a same-timestamp tie makes the note order
  // differ between runs. One second below and above the request rows pins the
  // verdict note last and the proposal first, so a screenshot is reproducible.
  await store.appendActivity(buildActivityEvent({
    type: 'review-verdict',
    topicId: BROWSER_TOPICS.inbox,
    summary: '自动评审通过',
    details: { requestId: 'req-browser-auto', verdict: 'pass' },
  }, new Date(now.getTime() - 1_000)))
  await store.appendActivity(decisionProposedActivity(inboxTopic, {
    proposalId: 'prob-browser-1',
    proposalPath: 'docs/browser-plan.md',
    title: '浏览器提案',
    summary: '提案：把浏览器 lane 的场景补齐到 floors 可评审',
  }, new Date(now.getTime() + 1_000)))
  return {
    repoPath,
    masterSessionId,
    topics: Object.fromEntries(topics.map(entry => [entry.topicId, entry])),
    requests: BROWSER_REQUESTS,
    requestSpecs,
    now,
  }
}

/**
 * Seed one work item with one anchored thread.
 *
 * The owner is the real primary Session: every `artifact.*` call resolves the
 * project through `ownerSessionId`, so a synthetic id would make the viewer
 * unreadable. The record deliberately carries `fsVersion: null`: the first
 * detail read reconciles it against the host fs token, which is exactly the path
 * a real registration takes when the fs version is unavailable at create time.
 */
async function seedArtifact(repoPath, ownerSessionId) {
  await writeFile(join(repoPath, 'docs', 'browser-spec.md'), BROWSER_SPEC, 'utf8')
  const createdAt = new Date().toISOString()
  const artifactDir = join(repoPath, '.dsh-cowork', 'artifacts', BROWSER_ARTIFACT)
  await mkdir(artifactDir, { recursive: true })
  const record = {
    version: 1,
    artifactId: BROWSER_ARTIFACT,
    projectId: BROWSER_PROJECT_ID,
    ownerSessionId,
    title: '浏览器交付物',
    type: 'text',
    status: 'needs-feedback',
    files: [{
      path: BROWSER_SPEC_PATH,
      mediaType: 'text/markdown',
      editable: true,
      size: Buffer.byteLength(BROWSER_SPEC, 'utf8'),
      sha256: createHash('sha256').update(BROWSER_SPEC, 'utf8').digest('hex'),
      revision: 1,
      fsVersion: null,
      missing: false,
    }],
    primaryPath: BROWSER_SPEC_PATH,
    revision: 1,
    commentCount: 1,
    attachmentCount: 0,
    activeDispatch: null,
    createdAt,
    updatedAt: createdAt,
  }
  await writeFile(join(artifactDir, 'artifact.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  const comment = {
    version: 1,
    eventId: 'comment-event-browser-1',
    artifactId: BROWSER_ARTIFACT,
    commentId: 'comment-browser-1',
    threadId: 'comment-browser-1',
    type: 'create',
    author: 'user',
    body: '已有的浏览器批注',
    anchor: {
      kind: 'line-range',
      path: BROWSER_SPEC_PATH,
      startLine: 3,
      endLine: 3,
      quote: '第一段：逐行批注。',
      contextBefore: '',
      contextAfter: '第二段：模型与用户共享的版本。',
    },
    fileRevision: 1,
    createdAt,
  }
  await writeFile(join(artifactDir, 'comments.jsonl'), `${JSON.stringify(comment)}\n`, 'utf8')
}

/**
 * Seed a second workspace whose topic is the selected session itself, so the
 * panel renders the "back to master" breadcrumb (a topic session whose master
 * is a different, real session).
 */
export async function seedSecondaryProject(repoPath, { masterSessionId, topicId }) {
  const now = new Date().toISOString()
  const topic = makeTopicFixture()({
    topicId,
    title: '第二个浏览器会话',
    status: 'active',
    digest: '来自第二个 workspace',
    updatedAt: now,
    lastActiveAt: now,
  })
  const seed = makeSeedProject({ clock: () => new Date() })
  await seed(repoPath, [topic], { master: masterSessionId })
  return { repoPath, masterSessionId, topic }
}

/** The seeded work item whose published attachments the preview scenarios open. */
export const BROWSER_ATTACHMENT_ARTIFACT = 'artifact-browser-attachments'
/** A seeded work item with no attachments, for the empty page state. */
export const BROWSER_EMPTY_ARTIFACT = 'artifact-browser-empty'
/** The attachment work item's registered Markdown file. */
export const BROWSER_ATTACHMENT_PATH = 'docs/browser-attachments.md'
/** The empty work item's registered Markdown file. */
const BROWSER_EMPTY_PATH = 'docs/browser-empty.md'

/**
 * The published attachments of the seeded attachment work item, with the
 * natural sizes the preview assertions read back from the rendered image.
 *
 * The publish rows use the exact shape `cowork_artifact_attach` writes
 * (`source: 'model'`) and the comment refs use the shape a browser upload plus
 * comment submit writes (`source: 'user'`), so the page reads one real
 * `attachments.jsonl` instead of a mocked detail response.
 */
export const BROWSER_ATTACHMENTS = Object.freeze({
  rootThreadId: 'comment-browser-attachment-root',
  modelReplyId: 'comment-browser-attachment-model',
  userShot: Object.freeze({ attachmentId: 'attachment-browser-user-shot', name: 'shot.png', width: 640, height: 360 }),
  modelChart: Object.freeze({ attachmentId: 'attachment-browser-model-chart', name: 'model-chart.png', width: 1600, height: 400 }),
  userNote: Object.freeze({ attachmentId: 'attachment-browser-user-note', name: 'notes.txt' }),
  missing: Object.freeze({ attachmentId: 'attachment-browser-missing', name: 'missing.png', width: 320, height: 200 }),
  wide: Object.freeze({ attachmentId: 'attachment-browser-wide', name: 'wide.png', width: 2400, height: 600 }),
  long: Object.freeze({ attachmentId: 'attachment-browser-long', name: 'long.png', width: 600, height: 2400 }),
})

/** Head and tail of the seeded text attachment; the tail sits past the 64 KB preview cap. */
export const BROWSER_ATTACHMENT_TEXT_HEAD = 'BROWSER-TEXT-PREVIEW-HEAD'
export const BROWSER_ATTACHMENT_TEXT_TAIL = 'BROWSER-TEXT-PREVIEW-TAIL'

/** The Markdown the attachment work item registers; the image resolves from the publish log. */
const BROWSER_ATTACHMENT_MARKDOWN = [
  '# 附件联调',
  '',
  '模型生成的图表：',
  '',
  `![模型图表](cowork-attachment://${BROWSER_ATTACHMENTS.modelChart.attachmentId})`,
  '',
  '正文结尾。',
].join('\n')

/** One PNG chunk: length, type, payload, CRC-32. */
function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

/**
 * A solid-colour RGB PNG with the requested natural size.
 *
 * The lane needs real decodable images with known dimensions so the preview's
 * fit and zoom assertions can read back the natural size from `naturalWidth`.
 */
function makePng(width, height) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = 0x2f
    row[2 + x * 3] = 0x6f
    row[3 + x * 3] = 0xd0
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** The attachment ref one comment event and one publish row carry. */
function attachmentRefOf(spec, bytes) {
  return {
    attachmentId: spec.attachmentId,
    name: spec.name,
    mediaType: spec.name.endsWith('.png') ? 'image/png' : 'text/plain',
    size: bytes === null ? 0 : bytes.byteLength,
    sha256: bytes === null ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
  }
}

/** One publish row in the exact shape the attach tool writes. */
function publishRowOf(ref, source, publishedAt) {
  return {
    version: 1,
    attachmentId: ref.attachmentId,
    name: ref.name,
    mediaType: ref.mediaType,
    size: ref.size,
    sha256: ref.sha256,
    source,
    publishedAt,
  }
}

/** Write one upload byte file under the artifact directory. */
async function writeUpload(artifactDir, attachmentId, bytes) {
  const uploads = join(artifactDir, 'uploads')
  await mkdir(uploads, { recursive: true })
  await writeFile(join(uploads, attachmentId), bytes)
}

/**
 * Seed the published-attachment work item and the empty work item.
 *
 * The attachment item carries one user comment with an image, one model reply
 * with a second image, a text file past the preview cap, an image whose bytes
 * are deliberately absent (the missing state), and a wide/long image pair for
 * the fit assertions. The empty item has no publish log, comments, or uploads.
 * Both are seeded late by the browser scenario so the earlier scenarios keep
 * their own list counts.
 */
export async function seedAttachmentArtifacts(repoPath, ownerSessionId) {
  const createdAt = new Date().toISOString()
  await mkdir(join(repoPath, 'docs'), { recursive: true })
  await writeFile(join(repoPath, BROWSER_ATTACHMENT_PATH), BROWSER_ATTACHMENT_MARKDOWN, 'utf8')
  await writeFile(join(repoPath, BROWSER_EMPTY_PATH), '# 空附件\n\n还没有附件。\n', 'utf8')

  const artifactDir = join(repoPath, '.dsh-cowork', 'artifacts', BROWSER_ATTACHMENT_ARTIFACT)
  await mkdir(artifactDir, { recursive: true })
  const shotBytes = makePng(BROWSER_ATTACHMENTS.userShot.width, BROWSER_ATTACHMENTS.userShot.height)
  const chartBytes = makePng(BROWSER_ATTACHMENTS.modelChart.width, BROWSER_ATTACHMENTS.modelChart.height)
  const wideBytes = makePng(BROWSER_ATTACHMENTS.wide.width, BROWSER_ATTACHMENTS.wide.height)
  const longBytes = makePng(BROWSER_ATTACHMENTS.long.width, BROWSER_ATTACHMENTS.long.height)
  const noteBytes = Buffer.from(`${BROWSER_ATTACHMENT_TEXT_HEAD}\n${'x'.repeat(70_000)}\n${BROWSER_ATTACHMENT_TEXT_TAIL}\n`, 'utf8')
  const shotRef = attachmentRefOf(BROWSER_ATTACHMENTS.userShot, shotBytes)
  const chartRef = attachmentRefOf(BROWSER_ATTACHMENTS.modelChart, chartBytes)
  const noteRef = attachmentRefOf(BROWSER_ATTACHMENTS.userNote, noteBytes)
  const missingRef = attachmentRefOf(BROWSER_ATTACHMENTS.missing, null)
  const wideRef = attachmentRefOf(BROWSER_ATTACHMENTS.wide, wideBytes)
  const longRef = attachmentRefOf(BROWSER_ATTACHMENTS.long, longBytes)

  const file = {
    path: BROWSER_ATTACHMENT_PATH,
    mediaType: 'text/markdown',
    editable: true,
    size: Buffer.byteLength(BROWSER_ATTACHMENT_MARKDOWN, 'utf8'),
    sha256: createHash('sha256').update(BROWSER_ATTACHMENT_MARKDOWN, 'utf8').digest('hex'),
    revision: 1,
    fsVersion: null,
    missing: false,
  }
  const record = {
    version: 1,
    artifactId: BROWSER_ATTACHMENT_ARTIFACT,
    projectId: BROWSER_PROJECT_ID,
    ownerSessionId,
    title: '附件与预览',
    type: 'text',
    status: 'needs-feedback',
    files: [file],
    primaryPath: BROWSER_ATTACHMENT_PATH,
    revision: 1,
    commentCount: 2,
    attachmentCount: 6,
    activeDispatch: null,
    createdAt,
    updatedAt: createdAt,
  }
  await writeFile(join(artifactDir, 'artifact.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8')

  const root = {
    version: 1,
    eventId: 'comment-event-browser-attachment-root',
    artifactId: BROWSER_ATTACHMENT_ARTIFACT,
    commentId: BROWSER_ATTACHMENTS.rootThreadId,
    threadId: BROWSER_ATTACHMENTS.rootThreadId,
    type: 'create',
    author: 'user',
    body: '模型生成了附件图表',
    anchor: {
      kind: 'line-range',
      path: BROWSER_ATTACHMENT_PATH,
      startLine: 3,
      endLine: 3,
      quote: '模型生成的图表：',
      contextBefore: '# 附件联调',
      contextAfter: '![模型图表]',
    },
    fileRevision: 1,
    attachments: [shotRef],
    createdAt,
  }
  const reply = {
    version: 1,
    eventId: 'comment-event-browser-attachment-model',
    artifactId: BROWSER_ATTACHMENT_ARTIFACT,
    commentId: BROWSER_ATTACHMENTS.modelReplyId,
    threadId: BROWSER_ATTACHMENTS.rootThreadId,
    type: 'reply',
    author: 'model',
    body: '已生成图表并挂到文档。',
    attachments: [chartRef],
    createdAt,
  }
  await writeFile(join(artifactDir, 'comments.jsonl'), `${JSON.stringify(root)}\n${JSON.stringify(reply)}\n`, 'utf8')

  const publishes = [
    publishRowOf(shotRef, 'user', createdAt),
    publishRowOf(chartRef, 'model', createdAt),
    publishRowOf(noteRef, 'user', createdAt),
    publishRowOf(missingRef, 'user', createdAt),
    publishRowOf(wideRef, 'user', createdAt),
    publishRowOf(longRef, 'user', createdAt),
  ]
  await writeFile(join(artifactDir, 'attachments.jsonl'), `${publishes.map(row => JSON.stringify(row)).join('\n')}\n`, 'utf8')

  await writeUpload(artifactDir, shotRef.attachmentId, shotBytes)
  await writeUpload(artifactDir, chartRef.attachmentId, chartBytes)
  await writeUpload(artifactDir, noteRef.attachmentId, noteBytes)
  await writeUpload(artifactDir, wideRef.attachmentId, wideBytes)
  await writeUpload(artifactDir, longRef.attachmentId, longBytes)

  const emptyFile = {
    path: BROWSER_EMPTY_PATH,
    mediaType: 'text/markdown',
    editable: true,
    size: Buffer.byteLength('# 空附件\n\n还没有附件。\n', 'utf8'),
    sha256: createHash('sha256').update('# 空附件\n\n还没有附件。\n', 'utf8').digest('hex'),
    revision: 1,
    fsVersion: null,
    missing: false,
  }
  const emptyDir = join(repoPath, '.dsh-cowork', 'artifacts', BROWSER_EMPTY_ARTIFACT)
  await mkdir(emptyDir, { recursive: true })
  const emptyRecord = {
    version: 1,
    artifactId: BROWSER_EMPTY_ARTIFACT,
    projectId: BROWSER_PROJECT_ID,
    ownerSessionId,
    title: '空附件',
    type: 'text',
    status: 'needs-feedback',
    files: [emptyFile],
    primaryPath: BROWSER_EMPTY_PATH,
    revision: 1,
    commentCount: 0,
    attachmentCount: 0,
    activeDispatch: null,
    createdAt,
    updatedAt: createdAt,
  }
  await writeFile(join(emptyDir, 'artifact.json'), `${JSON.stringify(emptyRecord, null, 2)}\n`, 'utf8')
}

/**
 * Seed one plan-panel project through the real event log and KV store.
 *
 * The events use timestamps relative to `now` so the observe bar and gantt
 * stay inside their windows. Four tasks mirror the visual fixture (blocked,
 * pending, suspect, done), two assignments are in flight, one is released, two
 * inbox items stay open, and two open patch proposals let a scenario reject the
 * newer one and apply the older one against the real host routes.
 */
export async function seedPlanProject(repoPath, { sessionId = null, now = new Date() } = {}) {
  // The browser gate hashes this fixture file; writing the plan store files
  // directly keeps the seed data browser-owned instead of importing the
  // store/protocol modules. The host reads the files back through the real
  // stores, so the JSON shapes below mirror tests/fixtures/plan-builders.mjs
  // and src/protocol/defaults.ts.
  const budgets = {
    maxReplans: 5,
    maxStallsPerTask: 3,
    maxResetsPerTask: 2,
    tokens: null,
    wallClockMinutes: null,
  }
  const plan = (overrides = {}) => ({
    planId: 'P1',
    projectId: 'proj',
    rev: 1,
    goal: '测试计划',
    status: 'active',
    autonomy: 'manual',
    budgets,
    policies: [],
    policiesRev: 0,
    source: { kind: 'import', ref: 'test' },
    runParams: {},
    priority: 0,
    createdAt: '2026-12-05T06:00:00.000Z',
    updatedAt: '2026-12-05T06:00:00.000Z',
    ...overrides,
  })
  const feature = (featureId, overrides = {}) => ({
    featureId,
    planId: 'P1',
    title: `Feature ${featureId}`,
    dependsOn: [],
    topicId: null,
    ownedScope: [],
    status: 'active',
    ...overrides,
  })
  const contract = (overrides = {}) => ({
    objective: '完成任务',
    acceptance: [],
    inScope: [],
    outOfScope: [],
    inputs: [],
    outputs: [],
    estimate: { size: 'M', tokens: 50_000 },
    risk: 'low',
    affinity: { featureId: null, topicId: null },
    reviewPolicy: 'independent',
    policiesRev: 0,
    ...overrides,
  })
  const task = (taskId, featureId, overrides = {}) => {
    const { contract: contractOverrides, scope, ...rest } = overrides
    return {
      taskId,
      planId: 'P1',
      featureId,
      title: `Task ${taskId}`,
      contract: contract({ ...(scope === undefined ? {} : { inScope: scope }), ...contractOverrides }),
      dependsOn: [],
      status: 'ready',
      gate: 'none',
      attempts: 0,
      planRev: 1,
      readySince: '2026-12-05T05:00:00.000Z',
      documentId: null,
      ...rest,
    }
  }
  const assignment = (assignmentId, taskId, overrides = {}) => ({
    assignmentId,
    taskId,
    topicId: null,
    sessionId: null,
    documentId: null,
    state: 'running',
    lockedPaths: [],
    reservedAt: '2026-12-05T05:30:00.000Z',
    dispatchedAt: '2026-12-05T05:31:00.000Z',
    startedAt: '2026-12-05T05:32:00.000Z',
    leaseUntil: '2026-12-05T07:00:00.000Z',
    deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 180, reportGraceMinutes: 10 },
    lastProgressAt: null,
    stalls: 0,
    resets: 0,
    tokensAtStart: null,
    tokensAtEnd: null,
    releasedAt: null,
    ...overrides,
  })
  const projectId = planProjectId(repoPath)
  const planId = BROWSER_PLAN.planId
  const iso = (offsetMinutes) => new Date(now.getTime() - offsetMinutes * 60_000).toISOString()
  const t0 = iso(16)
  const t1 = iso(15)
  const t5 = iso(11)
  const tNow = now.toISOString()
  const ganttBeforeMidnight = shanghaiBeforeMidnight(now)

  const features = [
    feature('F-inbox', { planId, title: '统一收件箱', topicId: 'topic-browser-1', ownedScope: ['src/client/plan/plan-list.tsx'] }),
    feature('F-live', { planId, title: '实时推送', topicId: 'topic-browser-3', ownedScope: ['src/client/plan/plan-dag.tsx'] }),
    feature('F-board', { planId, title: '计划视图', topicId: 'topic-browser-4', ownedScope: ['src/client/plan/plan-views.tsx'], status: 'done' }),
  ]
  const taskContract = (objective) => contract({
    objective,
    acceptance: ['浏览器 lane 验收'],
    inScope: ['src/client/plan/plan-views.tsx'],
  })
  const makeTask = (taskId, featureId, title, overrides = {}) => task(taskId, featureId, {
    planId,
    title,
    contract: taskContract(title),
    readySince: t0,
    ...overrides,
  })
  const tasks = [
    makeTask('T1', 'F-inbox', '收件箱统一来源', { status: 'ready', attempts: 1 }),
    makeTask('T2', 'F-inbox', '收件箱截图基线', { dependsOn: ['T1'], status: 'pending', attempts: 0, readySince: null }),
    makeTask('T3', 'F-live', '实时推送', { status: 'suspect', attempts: 1 }),
    makeTask('T4', 'F-board', '列表视图', { status: 'done', attempts: 1, documentId: 'W1' }),
    makeTask('T6', 'F-live', '运行中的任务', { status: 'running', attempts: 1, documentId: 'W2' }),
    makeTask('T8', 'F-board', '旧版清理', { status: 'cancelled', attempts: 0, readySince: null }),
  ]
  const reserved = (assignmentId, taskId, reservedAt = t0) => assignment(assignmentId, taskId, {
    topicId: null,
    sessionId: null,
    state: 'reserved',
    reservedAt,
    dispatchedAt: null,
    startedAt: null,
    leaseUntil: null,
    lastProgressAt: null,
    tokensAtStart: null,
    tokensAtEnd: null,
    releasedAt: null,
  })
  const inboxItems = [
    {
      itemId: BROWSER_PLAN.blockerInbox,
      kind: 'blocker',
      priority: 'high',
      title: 'T1 受阻：收件箱标题要不要带来源计划的名称？',
      body: '收件箱标题要不要带来源计划的名称？演示里带与不带都能过。',
      planId,
      taskId: 'T1',
      msgId: null,
      actions: [
        { actionId: 'answer', label: '回复', primary: true },
        { actionId: 'cancel', label: '取消任务', primary: false },
        { actionId: 'open_session', label: '打开会话', primary: false },
      ],
      createdAt: t1,
      resolvedAt: null,
    },
    {
      itemId: BROWSER_PLAN.alertInbox,
      kind: 'alert',
      priority: 'high',
      title: 'T3 疑似停滞：会话 16 分钟没有进展',
      body: '会话 16 分钟没有进展。',
      planId,
      taskId: 'T3',
      msgId: null,
      sessionId: 'mem-session-browser-3',
      actions: [
        { actionId: 'requeue', label: '重新派发', primary: true },
        { actionId: 'cancel', label: '取消任务', primary: false },
      ],
      createdAt: tNow,
      resolvedAt: null,
    },
  ]

  const draftContract = (objective) => {
    const full = taskContract(objective)
    const { policiesRev, ...draft } = full
    return draft
  }
  const patchReason = '收件箱截图基线拆成两步，并补一个回归任务'
  const patch = {
    planId,
    baseRev: 1,
    reason: patchReason,
    ops: [
      {
        op: 'split',
        taskId: 'T2',
        into: [
          { taskId: 'T2a', featureId: 'F-inbox', title: '收件箱亮色基线', dependsOn: ['T1'], contract: draftContract('补齐统一收件箱的亮色截图基线') },
          { taskId: 'T2b', featureId: 'F-inbox', title: '收件箱暗色基线', dependsOn: ['T2a'], contract: draftContract('补齐统一收件箱的暗色截图基线') },
        ],
      },
      {
        op: 'add',
        tasks: [
          { taskId: 'T5', featureId: 'F-inbox', title: '收件箱回归', dependsOn: ['T2b'], contract: draftContract('补一条统一收件箱的回归用例') },
        ],
      },
    ],
  }
  const patchTasks = [
    makeTask('T2a', 'F-inbox', '收件箱亮色基线', { dependsOn: ['T1'], status: 'pending', attempts: 0, readySince: null }),
    makeTask('T2b', 'F-inbox', '收件箱暗色基线', { dependsOn: ['T2a'], status: 'pending', attempts: 0, readySince: null }),
    makeTask('T5', 'F-inbox', '收件箱回归', { dependsOn: ['T2b'], status: 'pending', attempts: 0, readySince: null }),
  ]
  const proposal = (proposalId, inboxItemId, createdAt) => ({
    proposalId,
    planId,
    patch,
    features: [],
    tasks: patchTasks,
    cancelledTaskIds: ['T2'],
    approvalReasons: ['manual'],
    issues: [],
    inboxItemId,
    status: 'open',
    createdAt,
    resolvedAt: null,
  })
  const patchInbox = (itemId) => ({
    itemId,
    kind: 'replan',
    priority: 'normal',
    title: `重规划：${patchReason}`,
    body: patchReason,
    planId,
    taskId: null,
    msgId: null,
    actions: [
      { actionId: 'apply_patch', label: '批准补丁', primary: true },
      { actionId: 'reject_patch', label: '驳回', primary: false },
    ],
    createdAt: tNow,
    resolvedAt: null,
  })
  const ev = (at, type, actor, payload) => ({ at, projectId, type, actor, payload })
  const policyOne = { policyId: 'policy-browser-1', text: '不要改协议文档', enforcedBy: null, createdAt: t0 }
  const policyTwo = { policyId: 'policy-browser-2', text: '子代理模型固定用 deepseek-flash', enforcedBy: 'subagentModel', createdAt: t1 }
  const decisionDocument = {
    documentId: 'doc-decision-browser', planId, taskId: null, title: '决策：统一收件箱',
    path: '.agents/notes/proposed/feature/2026-12-05-D1.md', kind: 'markdown',
    text: '# 提案：统一收件箱\n\n状态：proposed\n', revision: 1, createdAt: t1, updatedAt: t1,
  }
  const yesterday = shanghaiYesterdayNoon(now)
  const oldDocument = {
    documentId: 'doc-old-browser', planId: null, taskId: null, title: '旧资料',
    path: 'docs/old-browser.md', kind: 'markdown',
    text: '# 旧资料\n', revision: 1, createdAt: yesterday, updatedAt: yesterday,
  }
  const boardDocument = {
    documentId: 'W1', planId, taskId: 'T4', title: '列表视图',
    path: 'docs/p2-board.md', kind: 'markdown',
    text: BOARD_DOC_TEXT, revision: 1, createdAt: t1, updatedAt: t1,
  }
  const diagramDocument = {
    documentId: 'W2', planId, taskId: 'T6', title: '实时推送流程',
    path: 'docs/p6-runtime-flow.mmd', kind: 'diagram',
    text: DIAGRAM_DOC_TEXT, revision: 1, createdAt: t0, updatedAt: t0,
  }
  const notesDocument = {
    documentId: 'W3', planId, taskId: null, title: '收件箱验收记录',
    path: 'docs/p6-inbox-notes.md', kind: 'markdown',
    text: NOTES_DOC_TEXT, revision: 1, createdAt: t0, updatedAt: t0,
  }
  const boardThread = {
    threadId: 'TH1',
    documentId: 'W1',
    anchor: browserTextAnchor(BOARD_DOC_TEXT, '让用户一眼看清哪些任务在跑、哪些在等依赖', 1),
    element: null,
    anchorStatus: 'exact',
    comments: [
      {
        commentId: 'C1',
        author: 'user',
        body: '这句话有点长，拆开更好读。',
        attachments: [{
          attachmentId: 'ATT1',
          name: '截图.png',
          mediaType: 'image/png',
          size: Buffer.from(BROWSER_PNG_BASE64, 'base64').byteLength,
          url: `data:image/png;base64,${BROWSER_PNG_BASE64}`,
        }],
        createdAt: t1,
      },
      { commentId: 'C2', author: 'topic', body: '好，我提一个短一点的版本。', createdAt: t1 },
    ],
    resolved: false,
    askedAt: null,
    askedSessionId: null,
    createdAt: t1,
  }
  const boardSuggestion = (suggestionId, threadId, quote, replacement, rationale, createdAt) => ({
    suggestionId,
    documentId: 'W1',
    threadId,
    anchor: browserTextAnchor(BOARD_DOC_TEXT, quote, 1),
    replacement,
    author: 'topic',
    rationale,
    status: 'open',
    createdAt,
    resolvedAt: null,
  })
  const boardSuggestions = [
    boardSuggestion('SG1', 'TH1', '让用户一眼看清哪些任务在跑、哪些在等依赖', '让用户一眼看清任务在跑还是在等依赖', '回应批注：缩短句子。', t1),
    boardSuggestion('SG2', null, '默认展示当前计划，不额外选择', '默认展示当前计划，不额外选择视图', '把「选择视图」说清楚，避免和切换计划混淆。', t1),
    boardSuggestion(
      'SG3',
      null,
      '面板只认本地投影，不另造一份演示数据：',
      '面板只认本地投影，不另造一份演示数据：\n\n列表视图的计数全部来自同一次投影。',
      '补一句计数口径，和上面的数据来源对应。',
      t1,
    ),
  ]
  const diagramSuggestion = {
    suggestionId: 'SG-D1',
    documentId: 'W2',
    threadId: null,
    anchor: browserTextAnchor(DIAGRAM_DOC_TEXT, 'D[追加事件]', 1),
    replacement: 'D[追加事件入队]',
    author: 'topic',
    rationale: '把事件追加的时机说清楚。',
    status: 'open',
    createdAt: t0,
    resolvedAt: null,
  }
  const events = [
    ev(t0, 'plan.created', 'plugin', {
      plan: plan({
        planId, projectId, rev: 1, goal: BROWSER_PLAN.goal, status: 'active', autonomy: 'manual',
        runParams: { maxActiveTopics: 2 }, policies: [policyOne, policyTwo], policiesRev: 2,
        createdAt: t0, updatedAt: t0,
      }),
      features,
      tasks,
    }),
    ev(yesterday, 'document.created', 'master', { item: oldDocument }),
    ev(t1, 'plan.created', 'plugin', {
      plan: plan({
        planId: 'plan-browser-old', projectId, rev: 1, goal: '旧计划', status: 'done', autonomy: 'manual',
        runParams: {}, createdAt: t1, updatedAt: t1,
      }),
      features: [],
      tasks: [],
    }),
    ev(t1, 'project.run_params_changed', 'user', { runParams: { blackoutWindows: [{ from: '09:00', to: '12:00' }] } }),
    ev(t1, 'project.convention_changed', 'user', {
      added: { conventionId: 'conv-browser-1', text: '改动前先读契约', paths: ['docs/browser-plan.md'], topicId: null, createdAt: t1 },
      removedConventionId: null,
    }),
    ev(t1, 'document.created', 'master', { item: decisionDocument }),
    ev(t1, 'decision.proposed', 'master', {
      decision: {
        decisionId: 'D1', title: '统一收件箱', class: 'feature', status: 'proposed', date: '2026-12-05',
        documentId: decisionDocument.documentId, planId, taskId: null, supersedes: null, createdAt: t1, updatedAt: t1,
      },
    }),
    ev(t1, 'task.status_changed', 'plugin', { taskId: 'T1', from: 'ready', to: 'blocked', cause: 'blocker', note: null }),
    ev(t0, 'assignment.reserved', 'master', { assignment: reserved('A1', 'T1') }),
    ev(t0, 'assignment.dispatched', 'plugin', { assignmentId: 'A1', topicId: 'topic-browser-1', sessionId: 'mem-session-browser-1', route: 'create', sessionTokens: 1000 }),
    ev(t1, 'assignment.progress', 'topic', { assignmentId: 'A1', at: t1, sessionTokens: 4000 }),
    ev(t0, 'assignment.reserved', 'master', { assignment: reserved('A3', 'T3') }),
    ev(t0, 'assignment.dispatched', 'plugin', { assignmentId: 'A3', topicId: 'topic-browser-3', sessionId: 'mem-session-browser-3', route: 'rotate', sessionTokens: 500 }),
    ev(t1, 'assignment.progress', 'topic', { assignmentId: 'A3', at: t1, sessionTokens: 2500 }),
    ev(ganttBeforeMidnight, 'assignment.reserved', 'master', { assignment: reserved('A4', 'T4', ganttBeforeMidnight) }),
    ev(ganttBeforeMidnight, 'assignment.dispatched', 'plugin', { assignmentId: 'A4', topicId: 'topic-browser-4', sessionId: sessionId ?? 'mem-session-browser-5', route: 'create', sessionTokens: 0 }),
    ev(t5, 'assignment.progress', 'topic', { assignmentId: 'A4', at: t5, sessionTokens: 18000, progress: 1 }),
    ev(t5, 'assignment.released', 'topic', { assignmentId: 'A4', reason: 'done' }),
    ev(t0, 'assignment.reserved', 'master', { assignment: reserved('A6', 'T6') }),
    ev(t0, 'assignment.dispatched', 'plugin', { assignmentId: 'A6', topicId: 'topic-browser-3', sessionId: 'mem-session-browser-6', route: 'create', sessionTokens: 1000 }),
    ev(t0, 'session.observed', 'watchdog', { sessionId: 'mem-session-browser-6', running: false, pendingApprovalSince: null, lastEventAt: t0 }),
    ev(t1, 'assignment.progress', 'topic', { assignmentId: 'A6', at: t1, sessionTokens: 6000, progress: 0.5 }),
    ev(t1, 'session.observed', 'watchdog', { sessionId: 'mem-session-browser-6', running: true, pendingApprovalSince: t1, lastEventAt: t1 }),
    ...inboxItems.map(item => ev(item.createdAt, 'inbox.item_added', 'plugin', { item })),
    ev(tNow, 'plan.patch_proposed', 'master', { proposal: proposal('proposal-browser-apply', BROWSER_PLAN.patchApplyInbox, tNow) }),
    ev(tNow, 'inbox.item_added', 'master', { item: patchInbox(BROWSER_PLAN.patchApplyInbox) }),
    ev(tNow, 'plan.patch_proposed', 'master', { proposal: proposal('proposal-browser-reject', BROWSER_PLAN.patchRejectInbox, tNow) }),
    ev(tNow, 'inbox.item_added', 'master', { item: patchInbox(BROWSER_PLAN.patchRejectInbox) }),
    ev(tNow, 'interjection.classified', 'master', {
      interjection: {
        interjectionId: 'ij-browser-1', planId, kind: 'request', text: '给面板加个活动页',
        taskId: null, effect: { kind: 'replan_requested' }, createdAt: tNow, sessionId,
      },
    }),
    // Work items, seeded last so the activity stream and studio list include
    // them: W1 carries the annotated thread, two pending suggestions and an
    // image attachment; W2 is a diagram placeholder with one suggestion; W3 is
    // a manual draft that can be confirmed.
    ev(t0, 'document.created', 'master', { item: diagramDocument }),
    ev(t0, 'suggestion.proposed', 'topic', { suggestion: diagramSuggestion }),
    ev(t0, 'document.created', 'master', { item: notesDocument }),
    ev(t1, 'document.created', 'master', { item: boardDocument }),
    ev(t1, 'annotation.added', 'user', { thread: boardThread }),
    ...boardSuggestions.map((suggestion) => ev(suggestion.createdAt, 'suggestion.proposed', 'topic', { suggestion })),
  ]
  const topic = (topicId, title, linkedSession) => ({
    topicId,
    title,
    scope: '',
    ownedPaths: [],
    aliases: [],
    sessionId: linkedSession,
    archived: false,
  })
  const topics = {
    'topic-browser-1': topic('topic-browser-1', '统一收件箱', sessionId),
    'topic-browser-3': topic('topic-browser-3', '实时推送', null),
    'topic-browser-4': topic('topic-browser-4', '列表视图', null),
    'topic-browser-idle': topic('topic-browser-idle', '空闲主题', null),
  }
  // Same on-disk stores PlanEventLog/PlanKvStore write: one JSON event per
  // line with monotonic seq and a SHA-256 integrity marker, plus the version 1
  // project KV document.
  const storeDir = join(repoPath, '.dsh-cowork')
  const eventsText = `${events.map((event, index) => JSON.stringify({ seq: index + 1, ...event })).join('\n')}\n`
  const manifest = {
    version: 1,
    events: {
      digest: createHash('sha256').update(eventsText).digest('hex'),
      seq: events.length,
    },
    pending: null,
  }
  await mkdir(join(storeDir, 'kv'), { recursive: true })
  await writeFile(join(storeDir, 'events.jsonl'), eventsText, 'utf8')
  await writeFile(join(storeDir, 'plan-store.json'), `${JSON.stringify(manifest)}\n`, 'utf8')
  await writeFile(
    join(storeDir, 'kv', 'project.json'),
    `${JSON.stringify({ version: 1, entries: { 'plan.topics': topics } })}\n`,
    'utf8',
  )
  return {
    repoPath,
    projectId,
    planId,
    now,
    tasks: { blocked: 'T1', pending: 'T2', suspect: 'T3', done: 'T4' },
    patchTasks: ['T2a', 'T2b', 'T5'],
    inbox: { blocker: BROWSER_PLAN.blockerInbox, alert: BROWSER_PLAN.alertInbox },
  }
}
