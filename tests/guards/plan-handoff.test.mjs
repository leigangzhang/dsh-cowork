import assert from 'node:assert/strict'
import test from 'node:test'
import MarkdownIt from 'markdown-it'
import {
  validateHandoff, handoffDigest, renderHandoffMarkdown, projectHandoff,
} from '../../tools/plan/handoff.mjs'

function sample() {
  return {
    schemaVersion: 1, id: 'sample-1', planId: 'PT', taskId: 'PT4',
    status: 'needs-approval', subject: '启动 PT4',
    summary: '等待范围批准，尚未确定基线或提交业务改动。',
    from: { sessionId: 'example-coordinator', role: 'coordinator' },
    to: null, head: null, base: null, changedPaths: [], done: [],
    undone: ['确认工具和测试路径的写入许可'],
    verification: [{ command: 'check:repo-rules', exitCode: null, evidence: '未执行，等待开工授权' }],
    nextStep: ['请用户确认本次授权路径'], createdAt: '2026-12-28T00:00:00Z',
  }
}

function planned(data) {
  const { id, planId, taskId, head, base } = data
  return { evidence: [{ id, planId, taskId, head, base, ...data.verification[0], state: 'planned', signal: null }] }
}

function completed() {
  const path = '.dsh-cowork/gates/example.json'
  const row = { command: 'npm run check:repo-rules', exitCode: 0, evidence: path }
  const data = {
    ...sample(), status: 'done', head: 'a'.repeat(40), base: 'b'.repeat(40),
    from: { sessionId: 'example-reviewer', role: 'reviewer' },
    to: { sessionId: 'example-executor', role: 'executor' },
    git: { branch: 'task/PT-4-handoff', worktree: '.dsh-cowork/wt/PT-4', pr: 42, dirty: false },
    changedPaths: ['tools/example.mjs'], done: ['已核对'], undone: [],
    artifacts: ['docs/example.md'], evidencePaths: [path], verification: [row],
    findings: [{ path: 'tools/example.mjs', line: null, severity: 'P1', summary: '缺字段',
      requiredFix: '补字段', status: 'open' }],
    decisions: '保留原值', openQuestions: ['问题一', '问题二'], nextStep: '修复',
    context: { usedTokens: 10, limitTokens: 30, pressureTokens: 20 },
    deliveredAt: '2026-12-28T00:00:00.001Z',
  }
  const proof = {
    id: data.id, planId: data.planId, taskId: data.taskId, head: data.head, base: data.base,
    ...row, state: 'passed', signal: null, porcelain: [],
    sha256: 'c'.repeat(64), checkedSha256: 'c'.repeat(64),
    diffSha256: 'd'.repeat(64), checkedDiffSha256: 'd'.repeat(64),
  }
  return { data, options: { visiblePaths: new Set([path, ...data.artifacts]), evidence: [proof] } }
}

function rejected(input, field, options) {
  const result = validateHandoff(input, options)
  assert.equal(result.ok, false, field)
  assert.equal(result.errors[0].field, field)
  assert.ok(result.errors[0].message.length > 0)
}

test('v1 样例保留显式 null，读取时核对交接身份', () => {
  const data = sample()
  assert.deepEqual(validateHandoff(JSON.stringify(data), planned(data)), { ok: true, value: data })
  for (const key of ['id', 'planId', 'taskId']) {
    rejected(data, key, { identity: { ...data, [key]: 'other' } })
  }
})

test('逐个拒绝缺失的必填键，包括允许 null 的键', () => {
  const { data, options } = completed()
  const required = ['schemaVersion', 'id', 'planId', 'taskId', 'status', 'subject', 'summary',
    'from', 'to', 'head', 'base', 'changedPaths', 'done', 'undone', 'verification', 'createdAt']
  for (const key of required) {
    const copy = { ...data }
    delete copy[key]
    rejected(copy, key, options)
  }
  for (const key of ['from', 'to', 'git', 'verification', 'findings', 'context']) {
    const target = Array.isArray(data[key]) ? data[key][0] : data[key]
    for (const field of Object.keys(target)) {
      const copy = structuredClone(data)
      delete (Array.isArray(copy[key]) ? copy[key][0] : copy[key])[field]
      rejected(copy, Array.isArray(data[key]) ? key + '[0].' + field : key + '.' + field, options)
    }
  }
})

test('严格解码拒绝重复键、解析错误及未知字段，诊断不回显输入', () => {
  rejected('{"id":"one","id":"two"}', 'id')
  rejected('{"from":{"role":"executor","\\u0072ole":"reviewer"}}', 'from.role')
  rejected('{"private_example":1,"private_example":2}', '$')
  rejected('{"from":{"private_example":1,"private_example":2}}', 'from')
  rejected('{"verification":[{"private_example":1,"private_example":2}]}', 'verification[0]')
  rejected('{"from":{"id":1,"id":2}}', 'from')
  rejected('{"verification":[{"command":1,"command":2}]}', 'verification[0].command')
  rejected('{', '$')
  rejected({ ...sample(), extra: true }, '$')
  rejected({ ...sample(), from: { ...sample().from, extra: true } }, 'from')
  const result = validateHandoff('{"private-example":1,"private-example":2}')
  assert.doesNotMatch(JSON.stringify(result), /private-example/)
})

test('拒绝非法状态、标识、角色、摘要、时间、SHA 及越界输入', () => {
  for (const [key, value] of [
    ['schemaVersion', 2], ['id', '../other'], ['id', '.'], ['planId', ' '], ['taskId', 'a/b'],
    ['status', 'awaiting_review'], ['subject', '\t'], ['summary', '  '], ['head', 'abc'],
    ['base', 'A'.repeat(40)], ['createdAt', '2026-02-30T00:00:00Z'],
    ['deliveredAt', '2026-12-27T00:00:00Z'], ['done', null], ['undone', []],
    ['nextStep', []], ['verification', []], ['done', Array(257).fill('item')],
    ['summary', 'x'.repeat(8193)],
  ]) rejected({ ...sample(), [key]: value }, key)
  rejected({ ...sample(), from: { ...sample().from, role: 'user' } }, 'from.role')
  rejected({ ...sample(), to: { role: 'executor', sessionId: '' } }, 'to.sessionId')
  rejected({ ...sample(), status: 'blocked', nextStep: [] }, 'nextStep')
  rejected({ ...sample(), decisions: ['  '] }, 'decisions[0]')
  rejected(' '.repeat(262145), '$')
  rejected({ ...sample(), done: Array(33).fill('x'.repeat(8192)) }, '$')
})

test('拒绝非法嵌套值、不可见成果和越界路径', () => {
  const { data, options } = completed()
  for (const [key, field, value] of [
    ['git', 'pr', 0], ['git', 'dirty', 1], ['git', 'branch', ' '],
    ['git', 'worktree', '/tmp/example'], ['context', 'limitTokens', 0],
    ['context', 'usedTokens', -1], ['context', 'pressureTokens', 1.5],
    ['findings', 'line', -1], ['findings', 'severity', 'P4'], ['findings', 'status', 'unknown'],
    ['findings', 'requiredFix', ''], ['verification', 'evidence', ' '],
    ['verification', 'command', ''], ['verification', 'exitCode', 0.5],
    ['verification', 'exitCode', Number.MAX_SAFE_INTEGER + 1],
  ]) {
    const copy = structuredClone(data)
    const prefix = Array.isArray(copy[key]) ? key + '[0]' : key
    const target = Array.isArray(copy[key]) ? copy[key][0] : copy[key]
    target[field] = value
    rejected(copy, prefix + '.' + field, options)
  }
  for (const path of ['/tmp/example', 'a/../b', 'a//b', 'C:\\test', 'a/**', 'a/.env', 'a/./b']) {
    rejected({ ...sample(), changedPaths: [path] }, 'changedPaths[0]')
  }
  rejected(data, 'artifacts[0]', { ...options, visiblePaths: new Set(data.evidencePaths) })
  rejected(data, 'evidencePaths[0]', { ...options, visiblePaths: new Set(data.artifacts) })
})

test('执行结果必须绑定干净提交与证据摘要，中断和缺失账本不能充当未执行', () => {
  const { data, options } = completed()
  for (const change of [
    { head: 'e'.repeat(40) }, { base: 'e'.repeat(40) }, { taskId: 'other' },
    { planId: 'other' }, { signal: 'SIGTERM' }, { state: 'unknown' }, { exitCode: 1 },
    { checkedSha256: 'e'.repeat(64) }, { checkedDiffSha256: 'e'.repeat(64) },
    { porcelain: [' M tools/example.mjs'] }, { evidence: 'other.json' },
  ]) {
    rejected(data, 'verification[0]', { ...options, evidence: [{ ...options.evidence[0], ...change }] })
  }
  rejected(data, 'verification[0]', { ...options, evidence: [] })
  rejected(data, 'verification[0]', { ...options, evidence: [...options.evidence, ...options.evidence] })
  rejected({ ...data, git: { ...data.git, dirty: true } }, 'verification[0]', options)
  rejected({ ...data, head: null }, 'verification[0]', options)
  for (const evidence of ['SIGTERM', '账本缺失', '信号中断', '截断']) {
    rejected({ ...sample(), verification: [{ ...sample().verification[0], evidence }] }, 'verification[0].evidence')
  }
})

test('未执行项需要独立计划或跳过记录，拒绝中断、冲突和身份不符', () => {
  const { data, options } = completed()
  const row = data.verification[0]
  row.exitCode = null
  row.evidence = '进程被终止'
  const interrupted = { ...options.evidence[0], state: 'interrupted', signal: 'SIGTERM', exitCode: null }
  rejected(data, 'verification[0]', { ...options, evidence: [interrupted] })
  row.evidence = '跳过，等待依赖'
  const skipped = { ...planned(data).evidence[0], state: 'skipped' }
  assert.equal(validateHandoff(data, { ...options, evidence: [skipped] }).ok, true)
  rejected(data, 'verification[0]', { ...options, evidence: [] })
  rejected(data, 'verification[0]', { ...options, evidence: [skipped, interrupted] })
  for (const change of [
    { id: 'other' }, { planId: 'other' }, { taskId: 'other' }, { head: null }, { base: null },
    { command: 'npm test' }, { evidence: '其他原因' }, { exitCode: 0 }, { signal: 'SIGTERM' },
    { state: 'interrupted' }, { state: 'truncated' }, { state: 'unknown' },
  ]) {
    rejected(data, 'verification[0]', { ...options, evidence: [{ ...skipped, ...change }] })
  }
})

test('规范化保留数组顺序，同一交接的摘要与键顺序无关', () => {
  const { data, options } = completed()
  const result = validateHandoff(data, options)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.decisions, ['保留原值'])
  assert.deepEqual(result.value.nextStep, ['修复'])
  assert.deepEqual(result.value.openQuestions, data.openQuestions)
  assert.equal(handoffDigest(result.value), handoffDigest(validateHandoff(result.value, options).value))
  assert.equal(handoffDigest(result.value), handoffDigest({ ...result.value, from: { role: 'reviewer', sessionId: 'example-reviewer' } }))
  assert.notEqual(handoffDigest(result.value), handoffDigest({ ...result.value, summary: '新摘要' }))
  assert.equal(typeof data.decisions, 'string')
})

test('Markdown 按 PLAN 顺序渲染，转义文本且不生成本地证据链接', () => {
  const { data, options } = completed()
  data.summary = '### 注入\n[图](https://example.invalid) <script> & `code`'
  const md = renderHandoffMarkdown(validateHandoff(data, options).value)
  assert.deepEqual(md.match(/^## .+$/gm), [
    '## 元信息', '## 摘要', '## git 状态', '## 已完成', '## 未完成或阻塞',
    '## 改动路径和产物', '## 验证和证据', '## 未决 finding', '## 决策和开放问题',
    '## 下一步', '## 上下文预算与风险',
  ])
  assert.doesNotMatch(md, /^(?:###|[[]图)|<script>|\]\(https|`code`/m)
  assert.match(md, /缺字段/)
  assert.match(md, /example\.json/)
  assert.match(md, /npm run check:repo/)
  const input = sample()
  assert.match(renderHandoffMarkdown(validateHandoff(input, planned(input)).value), /未提供/)
})

test('Markdown 渲染保留路径内不同数量的空格', () => {
  const data = sample()
  data.changedPaths = ['docs/a  b.md', 'docs/a b.md']
  const md = renderHandoffMarkdown(validateHandoff(data, planned(data)).value)
  const html = new MarkdownIt().render(md)
  assert.match(html, /<li><code>docs\/a  b\.md<\/code><\/li>/)
  assert.match(html, /<li><code>docs\/a b\.md<\/code><\/li>/)
})

test('拒绝紧邻中英文标点的绝对路径，保留仓库相对路径及公开链接', () => {
  const data = sample()
  for (const summary of ['日志：/tmp/example.log', '日志，/tmp/example.log', '路径=/tmp/example',
    '路径（/tmp/example）', '路径:/tmp/example', '路径：C:\\example', '路径：\\\\host\\example']) {
    rejected({ ...data, summary }, 'summary', planned(data))
  }
  data.verification[0].evidence = '等待：/tmp/example'
  rejected(data, 'verification[0].evidence', planned(data))
  const { data: result, options } = completed()
  result.findings[0].requiredFix = '检查【/tmp/example】'
  rejected(result, 'findings[0].requiredFix', options)
  result.findings[0].requiredFix = '检查 docs/example.md，参考 https://example.org/path'
  assert.equal(validateHandoff(result, options).ok, true)
})

test('公开链接允许目录名以下划线结尾，仍拒绝紧随其后的本地路径', () => {
  const data = sample()
  const link = 'https://example.org/guide_/index.html'
  data.summary = '参考 ' + link
  assert.equal(validateHandoff(data, planned(data)).ok, true)
  for (const suffix of ['，/tmp/example', ',日志:/tmp/example', '?file=/tmp/example']) {
    rejected({ ...data, summary: data.summary + suffix }, 'summary', planned(data))
  }
})

test('公开链接后的中英文标点不能隐藏本地路径', () => {
  const data = sample()
  const link = 'https://example.org/doc'
  for (const suffix of [',日志:/tmp/example.log', ',/tmp/example', ';/tmp/example',
    '，日志：/tmp/example', '；/tmp/example', '。/tmp/example', '，C:\\example', '?file=/tmp/example']) {
    rejected({ ...data, summary: '参考 ' + link + suffix }, 'summary', planned(data))
  }
  const review = 'https://github.com/leigangzhang/dsh-cowork/pull/42#pullrequestreview-7'
  data.summary = '参考 ' + link + '/guide-v1.md，评审见 ' + review
  assert.equal(validateHandoff(data, planned(data)).ok, true)
  data.verification[0].evidence = review + ',日志:/tmp/example.log'
  rejected(data, 'verification[0].evidence', planned(data))
})

test('结构化相对路径允许目录名以标点结尾，仍要求成果和证据可见', () => {
  const { data, options } = completed()
  data.changedPaths = ['docs/draft-/file.md', 'docs/目录，/file.md', 'docs/a./file.md', 'docs/x_/file.md']
  data.git.worktree = '.dsh-cowork/wt-/PT-4'
  data.findings[0].path = data.changedPaths[0]
  data.artifacts = ['docs/draft-/report.md']
  const path = '.dsh-cowork/gates/run-/example.json'
  data.evidencePaths = [path]
  data.verification[0].evidence = path
  options.evidence[0].evidence = path
  rejected(data, 'artifacts[0]', options)
  options.visiblePaths.add(data.artifacts[0])
  rejected(data, 'evidencePaths[0]', options)
  options.visiblePaths.add(path)
  const result = validateHandoff(data, options)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.changedPaths, data.changedPaths)
  for (const bad of ['/tmp/example', '../outside', 'docs/../outside', 'C:\\outside', 'docs/.env',
    'docs/.git/config', 'docs/auth.json', 'docs/.dsh/sessions/example', 'https://example.org/doc']) {
    rejected({ ...data, changedPaths: [bad] }, 'changedPaths[0]', options)
  }
})

test('敏感文本和任意命令参数在生成输出前被拒绝', () => {
  for (const summary of ['Bearer demo-value', 'token=demo-value', 'password: demo-value',
    'cookie: demo-value', '私钥：示例', '查看 /Users/example/private', '读取 .env']) {
    rejected({ ...sample(), summary }, 'summary')
  }
  for (const command of ['npm run test:unit -- --private', 'check:repo-rules && other', 'ENV=demo npm test']) {
    rejected({ ...sample(), verification: [{ ...sample().verification[0], command }] }, 'verification[0].command')
  }
})

test('外发投影只保留公开事实，包含原评审角色，屏蔽自由文本和本地信息', () => {
  const { data, options } = completed()
  data.summary = 'example-reviewer 在 tools/example.mjs 上核对'
  const view = projectHandoff(validateHandoff(data, options).value)
  assert.equal(view.from.role, 'reviewer')
  assert.equal(view.to.role, 'executor')
  assert.deepEqual(view.verification, [{ command: 'npm run check:repo-rules', exitCode: 0 }])
  assert.doesNotMatch(JSON.stringify(view), /example-reviewer|example-executor|\.dsh-cowork|tools\/|docs\/|task\/|example\.json/)
  const reviewUrl = 'https://github.com/leigangzhang/dsh-cowork/pull/42#pullrequestreview-7'
  assert.equal(projectHandoff(data, reviewUrl).reviewUrl, reviewUrl)
  assert.throws(() => projectHandoff(data, reviewUrl.replace('42', '99')), /评审链接/)
  assert.throws(() => projectHandoff(data, reviewUrl + '?extra'), /评审链接/)
})
