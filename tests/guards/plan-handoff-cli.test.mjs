import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { gitEnvironment } from '../../scripts/lib/file-walk.mjs'
import { sha256 } from '../../scripts/lib/identity.mjs'
import { writeRunLedger } from '../../tools/gates/finalize.mjs'
import { GATES, RESOURCES } from '../../tools/gates/graph.mjs'
import { collectIdentity, initialRecords, LEDGER_HOME } from '../../tools/gates/ledger.mjs'
import { runCli } from '../../tools/plan/cli.mjs'

const branch = 'task/PT-4-handoff'
const runId = 'sample-run'
const command = 'npm run check:repo-rules'
const id = 'check-repo-rules'
const timestamp = '2026-12-28T00:00:00Z'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pt4-preview-'))
  const env = {
    ...gitEnvironment(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, timeout: 10000, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', branch)
  writeFileSync(join(root, '.gitignore'), '.dsh-cowork/\n')
  git('add', '.gitignore')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(root, 'report.md'), 'fixture')
  symlinkSync('report.md', join(root, 'alias.md'))
  git('add', 'report.md', 'alias.md')
  git('commit', '-qm', 'report')
  const identity = collectIdentity(root, base)
  const records = initialRecords([id])
  const gate = GATES.find((item) => item.id === id)
  const record = { exitCode: 0, signal: null, startedAt: timestamp, finishedAt: timestamp }
  Object.assign(records.get(id), record, {
    state: 'passed', durationMs: 0, attempts: 1, command: { ...record, command },
  })
  const { ledger, ledgerPath } = writeRunLedger({
    modeGateIds: [id], records, runId, identity, mode: 'static', argv: [], failFast: false,
    ledgerDir: join(root, ...LEDGER_HOME), graph: { gates: [gate], resources: RESOURCES }, selection: { gates: [gate] },
    startedAt: timestamp, startedMs: Date.parse(timestamp), lock: { queueMs: 0 }, env: {},
  })
  const evidence = [...LEDGER_HOME, runId + '.json'].join('/')
  const draft = {
    schemaVersion: 1, id: 'preview', planId: 'PT', taskId: 'PT-4', status: 'done',
    subject: '交接', summary: '检查完成', from: { role: 'executor', sessionId: 'sample' },
    to: null, head: identity.headSha, base, changedPaths: ['report.md'], artifacts: ['report.md'],
    done: [], undone: [], createdAt: timestamp, evidencePaths: [evidence],
    verification: [{ command, exitCode: 0, evidence }],
  }
  return { root, ledger, ledgerPath, draft, digest: sha256(readFileSync(ledgerPath)) }
}

async function preview({ root, draft, digest }, ...options) {
  let stdout = ''
  let stderr = ''
  const args = ['handoff', 'PT', 'PT-4', 'preview', runId, digest, ...options]
  const code = await runCli(args, {
    cwd: root,
    stdin: Readable.from([Buffer.from(JSON.stringify(draft))]),
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  return { code, stdout, stderr }
}

test('交接预览从临时 Git 仓库核对账本，输出同一份 JSON 和 Markdown', async () => {
  const sample = fixture()
  const result = await preview(sample, '--json')
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), sample.draft)
  const markdown = await preview(sample)
  assert.equal(markdown.code, 0, markdown.stderr)
  assert.ok(markdown.stdout.includes(command))
  assert.ok(markdown.stdout.includes(sample.draft.head))
})

test('拒绝错配目标、伪造退出码和穿越符号链接的产物', async () => {
  const sample = fixture()
  for (const change of [
    { taskId: 'PT-5' }, { head: 'a'.repeat(40) }, { artifacts: ['alias.md'] },
    { verification: [{ ...sample.draft.verification[0], exitCode: 1 }] },
  ]) {
    const result = await preview({ ...sample, draft: { ...sample.draft, ...change } })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
  }
  writeFileSync(join(sample.root, 'report.md'), 'changed')
  assert.equal((await preview(sample)).code, 1)
})

test('拒绝被替换的账本及摘要匹配但命令或信号不符的记录', async () => {
  const sample = fixture()
  const gate = sample.ledger.gates[0]
  gate.command.command = 'npm test'
  writeFileSync(sample.ledgerPath, JSON.stringify(sample.ledger))
  assert.match((await preview(sample)).stderr, /摘要/)
  sample.digest = sha256(readFileSync(sample.ledgerPath))
  assert.match((await preview(sample)).stderr, /命令/)
  gate.command.command = command
  gate.signal = 'SIGTERM'
  writeFileSync(sample.ledgerPath, JSON.stringify(sample.ledger))
  sample.digest = sha256(readFileSync(sample.ledgerPath))
  assert.match((await preview(sample)).stderr, /中断/)
})
