import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MAX_LINES,
  buildDigest,
  collectFiles,
  digestSource,
  docSummary,
  main,
  parseCli,
} from '../../.agents/skills/dispatcher-sessions/scripts/api-digest.mjs'

const TS_SOURCE = `/**
 * Plan storage. Second sentence is dropped.
 */
import { x } from './x.js'

/** Read one plan. */
export function readPlan(id: string, opts: { strict: boolean }): Plan | null {
  const secret = 'BODY_MARKER'
  return null
}

function hidden(): void {}

export const toKey = (id: string): string => {
  return 'BODY_MARKER' + id
}

export const LIMIT: number = 6

export const FLAGS = Object.freeze({ a: 1 })

export type Big =
  | 'a'
  | 'b'
  | 'c'
  | 'd'

export interface Small {
  readonly id: string
}

export class Store extends Base {
  #cache = new Map()
  private secretField = 1
  readonly root: string = '/'
  constructor(root: string) {
    super()
  }
  load(id: string): Plan {
    return 'BODY_MARKER'
  }
  private drop(): void {}
}

export * from './other.js'
export { readPlan as read } from './self.js'
`

/** A scratch directory removed after the test. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'api-digest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('docSummary keeps the first sentence and drops tags', () => {
  assert.equal(docSummary('/**\n * Plan storage. More text.\n * @param x ignored\n */'), 'Plan storage.')
  assert.equal(docSummary('/** 读一份计划。后面不要。 */'), '读一份计划。')
  assert.equal(docSummary('/** @returns only a tag */'), '')
})

test('digestSource renders exports as signatures without bodies', () => {
  const { text, exports } = digestSource(TS_SOURCE, 'src/store/plan.ts', { maxLines: 3 })
  assert.equal(exports, 9)
  assert.ok(!text.includes('BODY_MARKER'), 'no function or method bodies')
  assert.ok(!text.includes('hidden'), 'non-exported declarations are omitted')
  assert.match(text, /^## src\/store\/plan\.ts \(\d+ lines\)\nPlan storage\.$/mu)
  assert.match(text, /- L7-10 — Read one plan\.\n {4}export function readPlan\(id: string, opts: \{ strict: boolean \}\): Plan \| null$/mu)
  assert.match(text, /export const toKey = \(id: string\): string =>$/mu)
  assert.match(text, /export const LIMIT: number$/mu)
  assert.match(text, /export const FLAGS = Object\.freeze\(\{ a: 1 \}\)$/mu)
  assert.match(text, /export interface Small \{\n {6}readonly id: string\n {4}\}/mu)
  assert.match(text, /export \* from '\.\/other\.js'/u)
  assert.match(text, /export \{ readPlan as read \} from '\.\/self\.js'/u)
})

test('digestSource cuts long types and points at the rest with a sed range', () => {
  const { text } = digestSource(TS_SOURCE, 'src/store/plan.ts', { maxLines: 3 })
  assert.match(text, /\| 'b'\n {6}… \+2 lines: sed -n '25,26p' src\/store\/plan\.ts$/mu)
  assert.ok(!text.includes("| 'd'"))
})

test('digestSource lists only public class members', () => {
  const { text } = digestSource(TS_SOURCE, 'src/store/plan.ts')
  assert.match(text, /export class Store extends Base \{\n {6}readonly root: string\n {6}constructor\(root: string\)\n {6}load\(id: string\): Plan\n {4}\}/mu)
  assert.ok(!text.includes('#cache') && !text.includes('secretField') && !text.includes('drop'))
})

test('digestSource caps class members and handles JavaScript and empty files', () => {
  const members = Array.from({ length: 5 }, (_, index) => `  m${String(index)}() {}`).join('\n')
  const { text } = digestSource(`export class Wide {\n${members}\n}\n`, 'a.mjs', { maxLines: 2, doc: false })
  assert.match(text, / {6}m1\(\)\n {6}… \+3 members/u)
  assert.match(digestSource('/** Tool. */\nexport async function run(argv) { return 0 }\n', 'run.mjs').text, /export async function run\(argv\)$/mu)
  assert.match(digestSource('', 'empty.ts').text, /\(0 lines\)\n- \(no exports\)/u)
  assert.ok(!digestSource(TS_SOURCE, 'p.ts', { doc: false }).text.includes('Read one plan'))
})

test('collectFiles walks directories, skips tests, node_modules, and duplicates', (t) => {
  const root = scratch(t)
  mkdirSync(join(root, 'src', 'nested'), { recursive: true })
  mkdirSync(join(root, 'src', 'node_modules'), { recursive: true })
  for (const name of ['b.ts', 'a.mjs', 'a.test.mjs', 'types.d.ts', 'notes.md', 'nested/c.tsx', 'node_modules/dep.js']) {
    writeFileSync(join(root, 'src', name), 'export const x = 1\n')
  }
  const relative = (files) => files.map((file) => file.slice(root.length + 1))
  assert.deepEqual(relative(collectFiles(root, ['src', 'src/b.ts'])), ['src/a.mjs', 'src/b.ts', 'src/nested/c.tsx'])
  assert.deepEqual(relative(collectFiles(root, ['src/nested', 'src'], { includeTests: true })), [
    'src/nested/c.tsx',
    'src/a.mjs',
    'src/a.test.mjs',
    'src/b.ts',
  ])
})

test('buildDigest prints a header with counts and relative paths', () => {
  const texts = { '/r/x.ts': 'export function f(): void {}\n', '/r/y.ts': 'const z = 1\n' }
  const digest = buildDigest('/r', ['/r/x.ts', '/r/y.ts'], { read: (path) => texts[path] })
  assert.equal(digest.files, 2)
  assert.equal(digest.exports, 1)
  assert.match(digest.text, /^# API digest\n\n2 files, 1 exports\./u)
  assert.match(digest.text, /## x\.ts \(1 lines\)[\s\S]*## y\.ts \(1 lines\)\n- \(no exports\)\n$/u)
})

test('parseCli validates options', () => {
  assert.match(parseCli([]).message, /at least one/u)
  assert.match(parseCli(['--max-lines', '0', 'src']).message, /positive integer/u)
  assert.match(parseCli(['--budget', '0', 'src']).message, /--budget must be a positive integer/u)
  assert.match(parseCli(['--budget', '1.5', 'src']).message, /--budget must be a positive integer/u)
  assert.ok(parseCli(['--bogus', 'src']) instanceof Error)
  const cli = parseCli(['--root', '/r', '--no-doc', '--include-tests', '--out', 'd.md', 'src'])
  assert.deepEqual(cli, {
    root: '/r',
    out: 'd.md',
    maxLines: DEFAULT_MAX_LINES,
    budget: undefined,
    doc: false,
    includeTests: true,
    inputs: ['src'],
  })
  assert.equal(parseCli(['--budget', '40000', 'src']).budget, 40000)
})

test('main writes the digest file and exits 2 on usage errors or missing inputs', (t) => {
  const root = scratch(t)
  writeFileSync(join(root, 'm.ts'), 'export const m = 1\n')
  const stderr = []
  const write = process.stderr.write
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk))
    return true
  }
  t.after(() => {
    process.stderr.write = write
  })
  assert.equal(main(['--root', root, '--out', 'out/d.md', 'm.ts']), 0)
  assert.match(readFileSync(join(root, 'out', 'd.md'), 'utf8'), /export const m = 1/u)
  assert.equal(main(['--root', root, '--budget', '40000', 'm.ts']), 0)
  assert.equal(main(['--root', root, 'missing.ts']), 2)
  assert.equal(main([]), 2)
  assert.match(stderr.join(''), /1 files, 1 exports/u)
  assert.match(stderr.join(''), /ENOENT/u)
})

test('main refuses an over-budget digest with exit 3 and the actual character count', (t) => {
  const root = scratch(t)
  writeFileSync(join(root, 'm.ts'), 'export const m = 1\n')
  const stdout = []
  const stderr = []
  const writeOut = process.stdout.write
  const writeErr = process.stderr.write
  process.stdout.write = (chunk) => {
    stdout.push(String(chunk))
    return true
  }
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk))
    return true
  }
  t.after(() => {
    process.stdout.write = writeOut
    process.stderr.write = writeErr
  })
  assert.equal(main(['--root', root, '--budget', '1', '--out', 'over/d.md', 'm.ts']), 3)
  assert.equal(stdout.length, 0, 'over-budget digest is not printed')
  assert.equal(existsSync(join(root, 'over', 'd.md')), false, 'over-budget digest is not written')
  assert.match(stderr.join(''), /digest is \d+ chars, over --budget 1/u)
  assert.match(stderr.join(''), /--max-lines/u)
  assert.match(stderr.join(''), /narrow the inputs/u)
})
