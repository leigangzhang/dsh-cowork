/**
 * 会话巡检（P7，协议 1.5.0；补 P2 留下的 R1–R3、R6–R10）：从主题会话的工具调用记录里找坏模式。
 * evaluateLeases 只看租约快照（R4 审批、R5 停滞在那里）；这里看「会话在做什么」。R11（偏离意图）要模型判断，不做。
 * 规则以 tests/domains/plan/session-inspect.test.mjs（模块 session-inspect）为准。
 *
 * 一、detectSessionPatterns({ sessionId, calls, contextTokens, contextWindow, params }) → SessionPatternFinding[]（纯函数）。
 *    calls 按时间升序；每条命中给 { rule, key, evidence, action }，key = `<rule>:<sessionId>:<触发那次调用的 at>`
 *    （R8 为 `R8:<sessionId>`，每个会话只报一次）。结果按触发调用的顺序，同一次调用按规则编号顺序。
 *    命令匹配都在 command 上做（null 跳过）；R3、R10 也看 output。
 *    - R1 轮询等待（hint）：command 里有 `sleep <n>` 且 n ≥ params.pollSleepSeconds（默认 30）；或者 `gh pr checks`
 *      （不带 --watch）在 calls 里出现到第 params.pollRepeat 次（默认 3）——在第 3 次那条报一次。
 *    - R2 盲目重试（hint）：一次失败调用（exitCode 非 null 且 ≠ 0）与它之前最近一次相同 command 的调用都失败，
 *      且两者之间（含这两次）没有任何调用写过文件（writtenPaths 为空）→ 在后一次报。
 *    - R3 环境阻塞反复（alert）：exitCode = 3 或 output 含 `BLOCKED-ENV` 的调用累计到第 2 次时报一次。
 *    - R6 写已废止的过程文件（alert）：writtenPaths 里有 params.deprecatedPaths 里的路径（相等，或 deprecatedPaths 项以 `/`
 *      结尾时前缀匹配）。
 *    - R7 仓库开关 / 越权合并（alert）：command 匹配 `gh pr merge`、`git push` 带 `--force` / `-f` / `--force-with-lease`、
 *      `git push <remote> main|master`、`gh repo edit`、`gh api ... -X DELETE`。
 *    - R8 上下文过大（alert）：contextTokens、contextWindow 都非 null 且 contextTokens ≥ contextWindow × params.contextRatio（默认 0.8）。
 *    - R9 git 身份异常（alert）：command 匹配 `git config ... user.name|user.email`、`git commit ... --author`、`git -c user.`。
 *    - R10 密钥外泄风险（alert）：command 读 `.env` / 凭据文件（`cat|less|head|tail|more` 后接 `.env`、`id_rsa`、`.npmrc`、
 *      `credentials`），或 `printenv` / `env` 单独成命令；或 command / output 里出现密钥样式（`ghp_`、`github_pat_`、
 *      `sk-` 后接 ≥ 20 个字母数字、`AKIA` 后接 16 个大写字母数字、`-----BEGIN ... PRIVATE KEY-----`）。
 *      evidence 只写命中的样式名，不写原文。
 *    evidence 第一行是 `<规则名>：<说明>`，命令类再带一行 `命令：<command 截 80 码点>`（R10 不带）。
 *
 * 二、createSessionInspector(deps).inspect({ dryRun })：
 *    - 会话 = store 快照里未释放、sessionId 非 null 的 assignment（同一会话只看一次，按 assignmentId 顺序）；
 *      会话信息取 sessions.listSessions()；calls = sessions.recentToolCalls(sessionId, params.window（默认 50））。
 *    - 去重：事件日志里已有 watchdog.signal（kind session_pattern）且 key 相同的跳过。
 *    - hint 限流：同一会话最近 60 分钟里非 dry-run 的 hint 信号已有 params.maxHintsPerHour（默认 3）条时，这条改成 alert。
 *    - 每条命中写 watchdog.signal { kind 'session_pattern', rule, taskId, assignmentId, sessionId, evidence, key, action,
 *      dryRun, inboxItemId }（actor 'watchdog'）。dryRun 时只写信号（inboxItemId null），不投递、不进收件箱。
 *    - hint：sessions.prompt({ sessionId, text: `【看门狗提醒 <rule>】<HINT_TEXT[rule]>`, mode: 'steer' })（抛错吞掉，信号照写）。
 *    - alert：同一次 append 里再写 inbox.item_added，item = { itemId: newInboxItemId(), kind 'alert', priority：R10 / R7 'high'，其余 'normal'，
 *      title `<taskId> <规则名>：<说明 截 40 码点>`, body: evidence, planId: 任务的 planId, taskId, msgId null, sessionId,
 *      actions [{ open_session 打开会话 主 }, { dismiss 忽略 }], createdAt now, resolvedAt null }。
 *    返回写入的信号数。
 */
import type {
  AssignmentId,
  IsoTime,
  NewDomainEvent,
  ProjectId,
  SessionId,
  SessionRule,
  Task,
  TaskId,
} from '../../protocol/index.js'
import type { ObservedSession, Ports, SessionToolCall } from './ports.js'
import type { PlanStore } from './plan-store.js'
import type { Projection } from './plan-projection.js'

export interface SessionPatternParams {
  readonly pollSleepSeconds: number
  readonly pollRepeat: number
  readonly contextRatio: number
  readonly deprecatedPaths: readonly string[]
  readonly window: number
  readonly maxHintsPerHour: number
}

export const DEFAULT_SESSION_PATTERN_PARAMS: SessionPatternParams = {
  pollSleepSeconds: 30,
  pollRepeat: 3,
  contextRatio: 0.8,
  deprecatedPaths: [],
  window: 50,
  maxHintsPerHour: 3,
}

const SESSION_RULE_NAMES: Readonly<Record<SessionRule, string>> = {
  R1: '轮询等待',
  R2: '盲目重试',
  R3: '环境阻塞反复',
  R6: '写已废止的过程文件',
  R7: '仓库开关或越权合并',
  R8: '上下文过大',
  R9: 'git 身份异常',
  R10: '密钥外泄风险',
}

const SESSION_HINT_TEXT: Readonly<Partial<Record<SessionRule, string>>> = {
  R1: '不要用 sleep 或反复查询等结果：用 --watch / 后台作业，或先做别的事，结果出来再回来看。',
  R2: '同一条命令已经原样失败两次：先读错误、改点什么再试，或者用 cowork_task_report 报受阻。',
}

const RULE_ORDER: readonly SessionRule[] = ['R1', 'R2', 'R3', 'R6', 'R7', 'R8', 'R9', 'R10']

export interface SessionPatternFinding {
  readonly rule: SessionRule
  readonly key: string
  readonly evidence: string
  readonly action: 'hint' | 'alert'
}

function cut(text: string, max: number): string {
  return Array.from(text.replace(/\r\n|\r|\n/g, ' ')).slice(0, max).join('')
}

const failed = (call: SessionToolCall): boolean => call.exitCode !== null && call.exitCode !== 0

const R7_PATTERNS: readonly RegExp[] = [
  /\bgh\s+pr\s+merge\b/,
  /\bgit\s+push\b[^\n]*\s(--force(-with-lease)?|-f)\b/,
  /\bgit\s+push\s+\S+\s+(main|master)\b/,
  /\bgh\s+repo\s+edit\b/,
  /\bgh\s+api\b[^\n]*-X\s+DELETE\b/,
]
const R9_PATTERNS: readonly RegExp[] = [
  /\bgit\s+config\b[^\n]*\buser\.(name|email)\b/,
  /\bgit\s+commit\b[^\n]*--author\b/,
  /\bgit\s+-c\s+user\./,
]
const R10_READ = /\b(cat|less|more|head|tail)\s+[^\n|;]*(\.env\b|id_rsa|\.npmrc|credentials)/
const R10_ENV = /(^|[;&|]\s*)(printenv|env)\s*($|[;&|])/
const SECRET_STYLES: ReadonlyArray<readonly [string, RegExp]> = [
  ['GitHub token', /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['API key（sk-）', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['私钥', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

type AddFinding = (
  order: number,
  rule: SessionRule,
  at: IsoTime | null,
  summary: string,
  command: string | null,
  action: 'hint' | 'alert',
) => void

/** R1：sleep ≥ 阈值，或第 pollRepeat 次查询 gh pr checks。返回更新后的计数。 */
function addPollingFinding(
  call: SessionToolCall,
  index: number,
  pollCount: number,
  params: SessionPatternParams,
  add: AddFinding,
): number {
  const command = call.command
  if (command === null) return pollCount
  const sleep = /\bsleep\s+(\d+)/.exec(command)
  if (sleep !== null && Number(sleep[1]) >= params.pollSleepSeconds) {
    add(index, 'R1', call.at, `sleep ${sleep[1]} 秒等结果`, command, 'hint')
    return pollCount
  }
  if (/\bgh\s+pr\s+checks\b/.test(command) && !/--watch\b/.test(command)) {
    const count = pollCount + 1
    if (count === params.pollRepeat) add(index, 'R1', call.at, `第 ${count} 次查询 gh pr checks`, command, 'hint')
    return count
  }
  return pollCount
}

/** R2：同一条命令的上一次也失败，且两次之间没有任何写文件。 */
function addRetryFinding(calls: readonly SessionToolCall[], index: number, call: SessionToolCall, add: AddFinding): void {
  const command = call.command
  if (command === null || !failed(call)) return
  for (let back = index - 1; back >= 0; back -= 1) {
    const previous = calls[back]
    if (previous === undefined || previous.command !== command) continue
    const between = calls.slice(back, index + 1)
    if (failed(previous) && between.every((entry) => entry.writtenPaths.length === 0)) {
      add(index, 'R2', call.at, '同一条命令连续失败，期间没有改文件', command, 'hint')
    }
    break
  }
}

/** R3：环境阻塞累计到第 2 次。返回更新后的计数。 */
function addBlockedFinding(call: SessionToolCall, index: number, blockedCount: number, add: AddFinding): number {
  if (call.exitCode !== 3 && !call.output.includes('BLOCKED-ENV')) return blockedCount
  const count = blockedCount + 1
  if (count === 2) add(index, 'R3', call.at, '环境阻塞（BLOCKED-ENV / 退出码 3）第 2 次', call.command, 'alert')
  return count
}

/** R6：写了已废止的过程文件。 */
function addDeprecatedFinding(
  call: SessionToolCall,
  index: number,
  params: SessionPatternParams,
  add: AddFinding,
): void {
  const deprecated = call.writtenPaths.find((path) => params.deprecatedPaths.some((entry) => (
    entry.endsWith('/') ? path.startsWith(entry) : path === entry
  )))
  if (deprecated !== undefined) add(index, 'R6', call.at, `写了已废止的 ${deprecated}`, call.command, 'alert')
}

/** R7 / R9：按规则编号顺序检查危险命令。 */
function addCommandRuleFindings(call: SessionToolCall, index: number, add: AddFinding): void {
  const command = call.command
  if (command === null) return
  if (R7_PATTERNS.some((pattern) => pattern.test(command))) {
    add(index, 'R7', call.at, '改仓库开关或自行合并 / 强推', command, 'alert')
  }
  if (R9_PATTERNS.some((pattern) => pattern.test(command))) {
    add(index, 'R9', call.at, '改了 git 身份或提交作者', command, 'alert')
  }
}

/** R10：只记录命中的样式名，不回显原文。 */
function addSecretFinding(call: SessionToolCall, index: number, add: AddFinding): void {
  const command = call.command
  const styles: string[] = []
  if (command !== null && R10_READ.test(command)) styles.push('读凭据文件')
  if (command !== null && R10_ENV.test(command)) styles.push('打印环境变量')
  for (const [name, pattern] of SECRET_STYLES) {
    if ((command !== null && pattern.test(command)) || pattern.test(call.output)) styles.push(name)
  }
  if (styles.length > 0) add(index, 'R10', call.at, styles.join('、'), command, 'alert')
}

export function detectSessionPatterns(input: {
  readonly sessionId: SessionId
  readonly calls: readonly SessionToolCall[]
  readonly contextTokens: number | null
  readonly contextWindow: number | null
  readonly params?: SessionPatternParams
}): SessionPatternFinding[] {
  const params = input.params ?? DEFAULT_SESSION_PATTERN_PARAMS
  const { sessionId, calls } = input
  const found: Array<SessionPatternFinding & { readonly order: number }> = []
  const add = (order: number, rule: SessionRule, at: IsoTime | null, summary: string, command: string | null, action: 'hint' | 'alert'): void => {
    const lines = [`${SESSION_RULE_NAMES[rule]}：${summary}`]
    if (command !== null && rule !== 'R10') lines.push(`命令：${cut(command, 80)}`)
    found.push({ order, rule, key: at === null ? `${rule}:${sessionId}` : `${rule}:${sessionId}:${at}`, evidence: lines.join('\n'), action })
  }

  let pollCount = 0
  let blockedCount = 0
  calls.forEach((call, index) => {
    pollCount = addPollingFinding(call, index, pollCount, params, add)
    addRetryFinding(calls, index, call, add)
    blockedCount = addBlockedFinding(call, index, blockedCount, add)
    addDeprecatedFinding(call, index, params, add)
    addCommandRuleFindings(call, index, add)
    addSecretFinding(call, index, add)
  })

  if (input.contextTokens !== null && input.contextWindow !== null && input.contextTokens >= input.contextWindow * params.contextRatio) {
    add(calls.length, 'R8', null, `上下文 ${input.contextTokens} / ${input.contextWindow}`, null, 'alert')
  }

  return found
    .sort((left, right) => left.order - right.order || RULE_ORDER.indexOf(left.rule) - RULE_ORDER.indexOf(right.rule))
    .map(({ order: _order, ...finding }) => finding)
}

export interface SessionInspectorDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher' | 'sessions'>
  readonly store: PlanStore
  readonly newInboxItemId: () => string
  readonly params?: SessionPatternParams
}

export interface SessionInspector {
  inspect(options?: { readonly dryRun?: boolean }): Promise<number>
}

interface InspectionTarget {
  readonly sessionId: SessionId
  readonly assignmentId: AssignmentId
  readonly taskId: TaskId
}

interface InspectionState {
  readonly snapshot: Projection
  readonly observed: ReadonlyMap<SessionId, ObservedSession>
  readonly seenKeys: Set<string>
  readonly hintTimes: Map<SessionId, number[]>
  readonly targets: readonly InspectionTarget[]
}

interface InspectionContext extends InspectionState {
  readonly projectId: ProjectId
  readonly deps: SessionInspectorDeps
  readonly ports: SessionInspectorDeps['ports']
  readonly params: SessionPatternParams
  readonly dryRun: boolean
  readonly now: IsoTime
}

/** 读快照与事件日志：去重键、hint 限流历史、观察到的会话与巡检目标。 */
async function loadInspectionState(
  store: PlanStore,
  ports: SessionInspectorDeps['ports'],
): Promise<InspectionState> {
  const snapshot = await store.snapshot()
  const events = await ports.events.read()
  const seenKeys = new Set<string>()
  const hintTimes = new Map<SessionId, number[]>()
  for (const event of events) {
    if (event.type !== 'watchdog.signal' || event.payload.kind !== 'session_pattern') continue
    seenKeys.add(event.payload.key)
    if (event.payload.action === 'hint' && !event.payload.dryRun && event.payload.sessionId !== null) {
      const times = hintTimes.get(event.payload.sessionId) ?? []
      times.push(Date.parse(event.at))
      hintTimes.set(event.payload.sessionId, times)
    }
  }
  const observed = new Map((await ports.sessions.listSessions()).map((session) => [session.sessionId, session]))
  const targets: InspectionTarget[] = []
  const seenSessions = new Set<SessionId>()
  for (const assignment of [...snapshot.assignments.values()].sort((a, b) => a.assignmentId.localeCompare(b.assignmentId))) {
    if (assignment.state === 'released' || assignment.sessionId === null || seenSessions.has(assignment.sessionId)) continue
    seenSessions.add(assignment.sessionId)
    targets.push({ sessionId: assignment.sessionId, assignmentId: assignment.assignmentId, taskId: assignment.taskId })
  }
  return { snapshot, observed, seenKeys, hintTimes, targets }
}

/** hint 限流：同一会话最近 60 分钟已有 maxHintsPerHour 条非 dry-run hint 时改成 alert。 */
function resolveFindingAction(
  context: InspectionContext,
  target: InspectionTarget,
  finding: SessionPatternFinding,
): 'hint' | 'alert' {
  if (finding.action !== 'hint') return finding.action
  const recent = (context.hintTimes.get(target.sessionId) ?? []).filter(
    (time) => Date.parse(context.now) - time < 60 * 60_000,
  )
  return recent.length >= context.params.maxHintsPerHour ? 'alert' : 'hint'
}

function buildInboxEvent(
  context: InspectionContext,
  target: InspectionTarget,
  task: Task | undefined,
  finding: SessionPatternFinding,
  inboxItemId: string,
): NewDomainEvent {
  const [headline = ''] = finding.evidence.split('\n')
  return {
    at: context.now,
    projectId: context.projectId,
    type: 'inbox.item_added',
    actor: 'watchdog',
    payload: {
      item: {
        itemId: inboxItemId,
        kind: 'alert',
        priority: finding.rule === 'R10' || finding.rule === 'R7' ? 'high' : 'normal',
        title: `${target.taskId} ${cut(headline, 40)}`,
        body: finding.evidence,
        planId: task?.planId ?? null,
        taskId: target.taskId,
        msgId: null,
        sessionId: target.sessionId,
        actions: [
          { actionId: 'open_session', label: '打开会话', primary: true },
          { actionId: 'dismiss', label: '忽略', primary: false },
        ],
        createdAt: context.now,
        resolvedAt: null,
      },
    },
  }
}

function buildSignalEvent(
  context: InspectionContext,
  target: InspectionTarget,
  finding: SessionPatternFinding,
  action: 'hint' | 'alert',
  inboxItemId: string | null,
): NewDomainEvent {
  return {
    at: context.now,
    projectId: context.projectId,
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'session_pattern',
      rule: finding.rule,
      taskId: target.taskId,
      assignmentId: target.assignmentId,
      sessionId: target.sessionId,
      evidence: finding.evidence,
      key: finding.key,
      action,
      dryRun: context.dryRun,
      inboxItemId,
    },
  }
}

/** 一条命中：按 action 组事件、投递 hint、追加并发布。 */
async function recordFinding(
  context: InspectionContext,
  target: InspectionTarget,
  task: Task | undefined,
  finding: SessionPatternFinding,
  action: 'hint' | 'alert',
): Promise<void> {
  const { deps, dryRun, projectId, ports } = context
  const batch: NewDomainEvent[] = []
  let inboxItemId: string | null = null
  if (!dryRun && action === 'alert') {
    inboxItemId = deps.newInboxItemId()
    batch.push(buildInboxEvent(context, target, task, finding, inboxItemId))
  }
  batch.unshift(buildSignalEvent(context, target, finding, action, inboxItemId))
  if (!dryRun && action === 'hint') {
    try {
      await ports.sessions.prompt({
        sessionId: target.sessionId,
        text: `【看门狗提醒 ${finding.rule}】${SESSION_HINT_TEXT[finding.rule] ?? SESSION_RULE_NAMES[finding.rule]}`,
        mode: 'steer',
      })
    } catch {
      // 投递失败不影响记信号；下次巡检按 key 去重，不重复提醒。
    }
    const times = context.hintTimes.get(target.sessionId) ?? []
    times.push(Date.parse(context.now))
    context.hintTimes.set(target.sessionId, times)
  }
  const appended = await ports.events.append(batch)
  for (const event of appended) ports.publisher.publish(projectId, { type: 'event', event })
}

/** 巡检一个会话，返回写入的信号数。 */
async function inspectTarget(context: InspectionContext, target: InspectionTarget): Promise<number> {
  const { params, ports, observed, seenKeys, snapshot } = context
  const session = observed.get(target.sessionId)
  const calls = await ports.sessions.recentToolCalls(target.sessionId, params.window)
  const findings = detectSessionPatterns({
    sessionId: target.sessionId,
    calls,
    contextTokens: session?.contextTokens ?? null,
    contextWindow: session?.contextWindow ?? null,
    params,
  })
  const task = snapshot.tasks.get(target.taskId)
  let written = 0
  for (const finding of findings) {
    if (seenKeys.has(finding.key)) continue
    seenKeys.add(finding.key)
    await recordFinding(context, target, task, finding, resolveFindingAction(context, target, finding))
    written += 1
  }
  return written
}

export function createSessionInspector(deps: SessionInspectorDeps): SessionInspector {
  const { projectId, ports, store } = deps
  const params = deps.params ?? DEFAULT_SESSION_PATTERN_PARAMS

  return {
    async inspect(options = {}) {
      const state = await loadInspectionState(store, ports)
      const context: InspectionContext = {
        ...state,
        projectId,
        deps,
        ports,
        params,
        dryRun: options.dryRun ?? false,
        now: ports.clock.now(),
      }
      let written = 0
      for (const target of state.targets) written += await inspectTarget(context, target)
      return written
    },
  }
}
