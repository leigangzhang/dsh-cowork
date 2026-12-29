import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runCli } from '../../tools/plan/cli.mjs'
import { snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { openStore, STORE_SCHEMA_VERSION } from '../../tools/plan/store.mjs'

const fixture = new URL('../fixtures/plan/PT.lock.json', import.meta.url)
const entry = fileURLToPath(new URL('../../tools/plan/cli.mjs', import.meta.url))

function setup(t, linked = false) {
  const directory = mkdtempSync(join(tmpdir(), 'plan-render-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const checkout = join(directory, 'checkout')
  const root = join(directory, 'task')
  mkdirSync(checkout)
  if (linked) {
    const git = (args) => execFileSync('git', args, { cwd: checkout, timeout: 10_000, stdio: 'pipe' })
    git(['init', '-q', '-b', 'main'])
    git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'])
    git(['worktree', 'add', '--detach', root])
  }
  const file = join(root, '.plan', 'PT.lock.json')
  const dbPath = join(checkout, '.dsh-cowork', 'plan', 'PT.db')
  mkdirSync(join(root, '.plan'), { recursive: true })
  mkdirSync(join(checkout, '.dsh-cowork', 'plan'), { recursive: true })
  const snapshot = JSON.parse(readFileSync(fixture, 'utf8'))
  for (const task of snapshot.tasks) task.scope = []
  snapshot.checksum = snapshotChecksum(snapshot)
  writeFileSync(file, JSON.stringify(snapshot))
  return { root, file, dbPath, checkout }
}

function run(root, args, expected = 0) {
  const result = spawnSync(process.execPath, [entry, 'render', ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, expected, result.stderr)
  if (expected !== 0) {
    assert.equal(result.stdout, '')
    assert.notEqual(result.stderr, '')
  } else {
    assert.match(result.stdout, /^<!doctype html>/)
    assert.match(result.stdout, /<\/html>\n$/)
  }
  return result.stdout
}

test('KEY 和文件输出相同的静态图，缺库与不可读分开显示', (t) => {
  const { root, file, dbPath } = setup(t, true)
  const html = run(root, ['PT'])
  assert.equal(run(root, [file]), html)
  assert.match(html, /没有运行数据库/)
  assert.match(html, /data-from="PT1" data-to="PT2"/)
  writeFileSync(dbPath, 'invalid database')
  assert.match(run(root, ['PT']), /运行数据库不可读/)
})

test('只读 SQLite 状态与快照完成标记并列，保留两份原始文件', (t) => {
  const { root, file, dbPath } = setup(t, true)
  const db = openStore(dbPath)
  try {
    db.prepare('INSERT INTO task_state (task_id,plan_id,feature_id,title,status,attempts,plan_rev) VALUES (?,?,?,?,?,?,?)')
      .run('PT2', 'PT', 'feature:PT2', 'SQLite layer', 'in_review', 0, 1)
    db.pragma('user_version = 4')
  } finally {
    db.close()
  }
  const before = readFileSync(dbPath)
  const snapshot = readFileSync(file)
  const html = run(root, ['PT'])
  const pt1 = html.match(/<g data-task="PT1"[^>]*>(.*?)<\/g>/)[1]
  const pt2 = html.match(/<g data-task="PT2"[^>]*>(.*?)<\/g>/)[1]
  assert.match(pt1, /未记录/)
  assert.match(pt1, /快照未完成/)
  assert.match(pt2, /评审中 · Inflight/)
  assert.match(pt2, /快照已完成/)
  assert.ok(existsSync(dbPath + '-wal'))
  assert.ok(existsSync(dbPath + '-shm'))
  assert.deepEqual(readFileSync(dbPath), before)
  assert.deepEqual(readFileSync(file), snapshot)
})

test('参数、文件、校验和不支持的数据库版本出错时 stdout 为空', (t) => {
  const { root, file, dbPath } = setup(t, true)
  for (const args of [[], ['PT', '--json'], ['bad-key'], ['NOPE']]) run(root, args, 2)
  const db = openStore(dbPath)
  try {
    db.pragma('user_version = ' + (STORE_SCHEMA_VERSION + 1))
  } finally {
    db.close()
  }
  const before = readFileSync(dbPath)
  run(root, ['PT'], 2)
  assert.deepEqual(readFileSync(dbPath), before)
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  snapshot.title += ' changed'
  writeFileSync(file, JSON.stringify(snapshot))
  run(root, ['PT'], 1)
  writeFileSync(file, '{}')
  run(root, ['PT'], 1)
})

test('显式指定主检出，渲染失败时不输出部分页面', async (t) => {
  const { root, file, dbPath, checkout } = setup(t)
  writeFileSync(dbPath, 'invalid database')
  let html = ''
  let errors = ''
  const io = {
    cwd: root, resolveCheckoutRoot: () => checkout,
    stdout: { write: (text) => { html += text } },
    stderr: { write: (text) => { errors += text } },
  }
  assert.equal(await runCli(['render', 'PT'], io), 0)
  assert.match(html, /运行数据库不可读/)
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  snapshot.tasks[0].title += '\u0080'
  snapshot.checksum = snapshotChecksum(snapshot)
  writeFileSync(file, JSON.stringify(snapshot))
  html = ''
  assert.equal(await runCli(['render', 'PT'], io), 2)
  assert.equal(html, '')
  assert.match(errors, /控制字符/)
})
