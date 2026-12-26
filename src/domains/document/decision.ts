/**
 * 决策记录（P7，协议 1.4.0）：照搬 dsh-cowork `.agents/notes/` 的生命周期、类别与固定骨架（2026-12-06 用户定）。
 * 规则以 tests/domains/document/decision.test.mjs（模块 decision）为准；写法见 skills/decision-record/SKILL.md。
 *
 * 一、骨架（DECISION_SECTIONS）：正文是 markdown，`## ` 二级标题即小节。按状态：
 *    - proposed：必有 问题 / 方案 / 不变量影响 / 考虑过的替代方案 / 验收标准 / 风险；可选 交付阶段。
 *    - implemented：必有 问题 / 决定 / 不变量影响 / 考虑过的替代方案 / 后果 / 测试；不能有 方案 / 验收标准 / 风险 / 交付阶段
 *      （落地是骨架重写：方案 → 决定，验收标准与风险并进后果，验收编号留在测试）。
 *    - rejected：必有 问题 / 方案 / 不变量影响 / 考虑过的替代方案 / 驳回理由；不能有 决定 / 后果（问题与方案冻结在提出时的样子）。
 *    decisionTemplate(status, { title, class, date }) 给出该状态的模板（首行 `# 提案：` / `# 决定：` / `# 驳回：` + 标题，
 *    再是 `状态：`、`日期：`、`类别：` 三行，然后各小节带 `<…>` 占位）。class / date 为 null 时写占位（六个类别用 ` | ` 连接、
 *    `<yyyy-mm-dd，首次提出的日期>`）：skills/decision-record/templates/<status>.md 就是 title `<一句话标题>` 的这份。
 *
 * 二、checkDecisionBody(status, markdown) → 问题列表（空 = 合格），按顺序：
 *    1. 每个缺少的必有小节 `缺少小节「X」`（按骨架顺序）；
 *    2. 每个不该有的小节 `<status> 不该有小节「X」`；
 *    3. 每个在场的必有小节内容为空 `小节「X」是空的`。「空」= 去掉 HTML 注释、空行、只剩模板占位的行（去掉 `<…>`、`[A1]` 编号与 markdown 记号后什么也不剩）之后没有内容。
 *    「考虑过的替代方案」空时也是这条（README：每个生命周期都要非空的替代方案）。
 *
 * 三、decisionPath(record) = `.agents/notes/<status>/<class>/<date>-<decisionId>.md`（记录的身份是 id，不随状态改；路径随状态变）。
 *
 * 四、createDecisions(deps).propose({ title, class, body, planId?, taskId?, supersedes? }) → DecisionResult。
 *    拒绝（ok false，decisionId / path null，不写事件）按顺序：
 *    `标题为空`（去首尾空白后）→ `未知类别：<class>` → `计划不存在：<planId>` → `任务不存在：<taskId>`（给了 planId 时任务要在该计划里）
 *    → `要推翻的记录不存在：<id>` → `只能推翻已落地的记录：<status>` → `正文不合 proposed 骨架：` + 问题用「；」连接。
 *    执行：一次 append（actor 'master'）：
 *    - document.created { item: { documentId: newDocumentId(), planId ?? null, taskId: null（正文不挂到任务的 documentId 上），
 *      title: `决策：<title>`, path: decisionPath, kind 'markdown', text: body, revision 1, createdAt/updatedAt now } }；
 *    - decision.proposed { decision: { decisionId: newDecisionId(), title（去空白）, class, status 'proposed',
 *      date: now 按 utcOffsetMinutes 的本地日期, documentId, planId ?? null, taskId ?? null, supersedes ?? null, createdAt/updatedAt now } }。
 *    summary `已记为提案：<path>`。
 *
 * 五、resolve({ decisionId, status, body })：拒绝按顺序：`记录不存在：<id>` → status 不是 implemented / rejected：`只能落地或驳回`
 *    → 记录不是 proposed：`记录已是 <status>；落地后的决定不原地改，推翻请新写一条并用 supersedes 指向它`
 *    → `正文不合 <status> 骨架：…`。
 *    执行：一次 append（actor 'master'）：document.revised { documentId, revision: 当前 + 1, text: body, source 'topic', path: 新状态的 decisionPath }，
 *    再 decision.resolved { decisionId, status, revision }。summary `已<落地|驳回>：<新 path>`。
 *
 * 六、projectDecisions(events)：按 seq 折叠 decision.proposed（插入）与 decision.resolved（status、updatedAt = at），返回 Map。
 */
import {
  DECISION_CLASSES,
  type DecisionClass,
  type DecisionId,
  type DecisionRecord,
  type DecisionStatus,
  type DomainEvent,
  type IsoTime,
  type NewDomainEvent,
  type PlanId,
  type ProjectId,
  type TaskId,
  type Document,
  type DocumentId,
} from '../../protocol/index.js'
import type { Ports } from '../plan/ports.js'
import type { PlanStore } from '../plan/plan-store.js'
import type { Projection } from '../plan/plan-projection.js'
import { EMPTY_DOCUMENTS, projectDocuments } from './document.js'

/** 类别的中文名（活动流、工作室卡片用）。 */
export const DECISION_CLASS_NAMES: Readonly<Record<DecisionClass, string>> = {
  feature: '功能',
  'bug-fix': '缺陷修复',
  simplification: '简化',
  architecture: '架构',
  process: '流程',
  testing: '测试',
}

/** 状态的中文名。 */
export const DECISION_STATUS_NAMES: Readonly<Record<DecisionStatus, string>> = {
  proposed: '提案',
  implemented: '已落地',
  rejected: '已驳回',
}

export interface DecisionSkeleton {
  readonly required: readonly string[]
  readonly optional: readonly string[]
  readonly forbidden: readonly string[]
}

const DECISION_SECTIONS: Readonly<Record<DecisionStatus, DecisionSkeleton>> = {
  proposed: {
    required: ['问题', '方案', '不变量影响', '考虑过的替代方案', '验收标准', '风险'],
    optional: ['交付阶段'],
    forbidden: ['决定', '后果', '测试', '驳回理由'],
  },
  implemented: {
    required: ['问题', '决定', '不变量影响', '考虑过的替代方案', '后果', '测试'],
    optional: [],
    forbidden: ['方案', '验收标准', '风险', '交付阶段', '驳回理由'],
  },
  rejected: {
    required: ['问题', '方案', '不变量影响', '考虑过的替代方案', '驳回理由'],
    optional: [],
    forbidden: ['决定', '后果'],
  },
}

const HEADING_PREFIX: Readonly<Record<DecisionStatus, string>> = { proposed: '提案', implemented: '决定', rejected: '驳回' }

const PLACEHOLDERS: Readonly<Record<string, string>> = {
  问题: '<动机：脱离方案也站得住。什么坏了、对谁、今天的代价。写事实和观察，不写形容词。>',
  方案: '<打算怎么改，用将来时。写清要加或要改的文件、键、接口、命令；未定的问题也放这里。>',
  决定: '<现在什么为真，用现在时。写清承载这个决定的文件、键、默认值、事件、命令，让读者能逐句对照代码。>',
  不变量影响: '<加了、改了或去掉了哪些产品不变量，为什么；没动的话说明不动的理由。>',
  考虑过的替代方案: '<必填，不能空。每个真实的替代方案一段，加粗开头，写它为什么输了。>\n\n**<替代方案 A>。** <为什么输了。>',
  验收标准: '<什么可观察的状态算完成。每条都能翻成断言、命令或截图，带稳定编号，并写出会变红的检查。>\n\n- [A1] <一条钉住行为的陈述> — `<检查>`',
  风险: '<可能出什么错、明知放弃了什么，以及什么情况下要重新考虑这个决定。>',
  交付阶段: '<可选。一次落不完时分成各自可交付、可测试的阶段；小改动删掉本节。>',
  后果: '<这个决定换来了什么、付出了什么。提案的验收标准与风险在这里写成现在时的事实。>',
  测试: '<现在由什么证明这个行为：具体文件或命令。保留提案里的编号，放在会变红的检查旁边；没钉住的写「未钉住」并说明为什么可以接受。>\n\n- [A1] <一条钉住行为的陈述> — `<检查>`',
  驳回理由: '<完整的结论：哪条证据、约束或代价决定了它；这次驳回排除了什么；将来的提案要赢需要什么改变。>',
}

export function decisionTemplate(
  status: DecisionStatus,
  input: { readonly title: string; readonly class: DecisionClass | null; readonly date: string | null },
): string {
  const skeleton = DECISION_SECTIONS[status]
  const lines = [
    `# ${HEADING_PREFIX[status]}：${input.title}`,
    '',
    `状态：${status}`,
    `日期：${input.date ?? '<yyyy-mm-dd，首次提出的日期>'}`,
    `类别：${input.class ?? DECISION_CLASSES.join(' | ')}`,
  ]
  for (const name of [...skeleton.required, ...skeleton.optional]) {
    lines.push('', `## ${name}`, '', PLACEHOLDERS[name] ?? '<…>')
  }
  return `${lines.join('\n')}\n`
}

/** `## ` 小节 → 内容（不含标题行）。同名小节只取第一个。 */
function decisionSections(markdown: string): ReadonlyMap<string, string> {
  const sections = new Map<string, string>()
  let current: string | null = null
  let buffer: string[] = []
  const flush = (): void => {
    if (current !== null && !sections.has(current)) sections.set(current, buffer.join('\n'))
  }
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading !== null && !line.startsWith('###')) {
      flush()
      current = heading[1] ?? ''
      buffer = []
      continue
    }
    if (current !== null) buffer.push(line)
  }
  flush()
  return sections
}

/** 只剩模板占位的行：去掉 `<…>`、验收编号 `[A1]` 和 markdown 记号（* - ` — 。：）后什么也不剩。 */
function isPlaceholderLine(line: string): boolean {
  if (!line.includes('<')) return false
  return line
    .replace(/<[^<>]*>/g, '')
    .replace(/\[[A-Z]\d+\]/g, '')
    .replace(/[\s*`\-—–。.:：]/g, '') === ''
}

function isBlankContent(content: string): boolean {
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, '')
  return withoutComments
    .split('\n')
    .map((line) => line.trim())
    .every((line) => line === '' || isPlaceholderLine(line))
}

export function checkDecisionBody(status: DecisionStatus, markdown: string): string[] {
  const skeleton = DECISION_SECTIONS[status]
  const sections = decisionSections(markdown)
  const issues: string[] = []
  for (const name of skeleton.required) if (!sections.has(name)) issues.push(`缺少小节「${name}」`)
  for (const name of skeleton.forbidden) if (sections.has(name)) issues.push(`${status} 不该有小节「${name}」`)
  for (const name of skeleton.required) {
    const content = sections.get(name)
    if (content !== undefined && isBlankContent(content)) issues.push(`小节「${name}」是空的`)
  }
  return issues
}

export function decisionPath(record: Pick<DecisionRecord, 'decisionId' | 'status' | 'class' | 'date'>): string {
  return `.agents/notes/${record.status}/${record.class}/${record.date}-${record.decisionId}.md`
}

/** 按 utcOffsetMinutes 的本地日期 yyyy-mm-dd。 */
export function localDate(at: IsoTime, utcOffsetMinutes: number): string {
  return new Date(Date.parse(at) + utcOffsetMinutes * 60_000).toISOString().slice(0, 10)
}

export function projectDecisions(events: readonly DomainEvent[]): ReadonlyMap<DecisionId, DecisionRecord> {
  const records = new Map<DecisionId, DecisionRecord>()
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.type === 'decision.proposed') records.set(event.payload.decision.decisionId, event.payload.decision)
    if (event.type === 'decision.resolved') {
      const record = records.get(event.payload.decisionId)
      if (record !== undefined) records.set(record.decisionId, { ...record, status: event.payload.status, updatedAt: event.at })
    }
  }
  return records
}

export interface DecisionResult {
  readonly ok: boolean
  readonly decisionId: DecisionId | null
  readonly path: string | null
  readonly summary: string
}

export interface DecisionDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher'>
  readonly store: PlanStore
  readonly newDecisionId: () => DecisionId
  readonly newDocumentId: () => DocumentId
  readonly utcOffsetMinutes: number
}

export interface Decisions {
  propose(input: {
    readonly title: string
    readonly class: DecisionClass
    readonly body: string
    readonly planId?: PlanId
    readonly taskId?: TaskId
    readonly supersedes?: DecisionId
  }): Promise<DecisionResult>
  resolve(input: {
    readonly decisionId: DecisionId
    readonly status: Exclude<DecisionStatus, 'proposed'>
    readonly body: string
  }): Promise<DecisionResult>
}

const fail = (summary: string): DecisionResult => ({ ok: false, decisionId: null, path: null, summary })

export function createDecisions(deps: DecisionDeps): Decisions {
  const { projectId, ports, store } = deps

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  const proposeRejection = async (
    input: Parameters<Decisions['propose']>[0],
    snapshot: Projection,
  ): Promise<DecisionResult | null> => {
    if (input.planId !== undefined && !snapshot.plans.has(input.planId)) return fail(`计划不存在：${input.planId}`)
    if (input.taskId !== undefined) {
      const task = snapshot.tasks.get(input.taskId)
      const feature = task === undefined ? undefined : snapshot.features.get(task.featureId)
      if (task === undefined || (input.planId !== undefined && feature?.planId !== input.planId)) {
        return fail(`任务不存在：${input.taskId}`)
      }
    }
    if (input.supersedes !== undefined) {
      const old = projectDecisions(await ports.events.read()).get(input.supersedes)
      if (old === undefined) return fail(`要推翻的记录不存在：${input.supersedes}`)
      if (old.status !== 'implemented') return fail(`只能推翻已落地的记录：${old.status}`)
    }
    const issues = checkDecisionBody('proposed', input.body)
    if (issues.length > 0) return fail(`正文不合 proposed 骨架：${issues.join('；')}`)
    return null
  }

  return {
    async propose(input) {
      const title = input.title.trim()
      if (title === '') return fail('标题为空')
      if (!(DECISION_CLASSES as readonly string[]).includes(input.class)) return fail(`未知类别：${input.class}`)
      const snapshot = await store.snapshot()
      const rejected = await proposeRejection(input, snapshot)
      if (rejected !== null) return rejected

      const now = ports.clock.now()
      const decisionId = deps.newDecisionId()
      const documentId = deps.newDocumentId()
      const decision: DecisionRecord = {
        decisionId,
        title,
        class: input.class,
        status: 'proposed',
        date: localDate(now, deps.utcOffsetMinutes),
        documentId,
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        supersedes: input.supersedes ?? null,
        createdAt: now,
        updatedAt: now,
      }
      const path = decisionPath(decision)
      const item: Document = {
        documentId,
        planId: decision.planId,
        taskId: null,
        title: `决策：${title}`,
        path,
        kind: 'markdown',
        text: input.body,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      await append([
        { at: now, projectId, type: 'document.created', actor: 'master', payload: { item } },
        { at: now, projectId, type: 'decision.proposed', actor: 'master', payload: { decision } },
      ])
      return { ok: true, decisionId, path, summary: `已记为提案：${path}` }
    },

    async resolve(input) {
      const events = await ports.events.read()
      const record = projectDecisions(events).get(input.decisionId)
      if (record === undefined) return fail(`记录不存在：${input.decisionId}`)
      if (input.status !== 'implemented' && input.status !== 'rejected') return fail('只能落地或驳回')
      if (record.status !== 'proposed') {
        return fail(`记录已是 ${record.status}；落地后的决定不原地改，推翻请新写一条并用 supersedes 指向它`)
      }
      const issues = checkDecisionBody(input.status, input.body)
      if (issues.length > 0) return fail(`正文不合 ${input.status} 骨架：${issues.join('；')}`)
      const item = projectDocuments(EMPTY_DOCUMENTS, events).items.get(record.documentId)
      if (item === undefined) return fail(`记录的正文不存在：${record.documentId}`)

      const now = ports.clock.now()
      const revision = item.revision + 1
      const path = decisionPath({ ...record, status: input.status })
      await append([
        {
          at: now,
          projectId,
          type: 'document.revised',
          actor: 'master',
          payload: { documentId: record.documentId, revision, text: input.body, source: 'topic', path },
        },
        { at: now, projectId, type: 'decision.resolved', actor: 'master', payload: { decisionId: record.decisionId, status: input.status, revision } },
      ])
      return {
        ok: true,
        decisionId: record.decisionId,
        path,
        summary: `已${input.status === 'implemented' ? '落地' : '驳回'}：${path}`,
      }
    },
  }
}
