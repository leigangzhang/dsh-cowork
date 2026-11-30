import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BASELINE_PATH,
  COMPONENT_ROOT,
  RULES,
  baselineProblems,
  componentViolations,
  isStyleModule,
  moduleViolations,
  readBaseline,
  styleGuardProblems,
} from '../../tools/check-ui-style.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const script = resolve(root, 'tools', 'check-ui-style.mjs')

/** A synthetic style module; the CSS lives in a template literal like the real modules. */
function styleModule(css, file = 'src/client/fixture-styles.ts') {
  return moduleViolations(file, `export const CSS = \`\n${css}\n\`\n`)
}

/** The baseline that freezes exactly `violations`, so only a mismatch can fail. */
function fixtureBaseline(violations) {
  const keys = [...new Set(violations.map((violation) => `${violation.file}|${violation.rule}`))]
  return {
    entries: keys.map((key) => {
      const [file, rule] = key.split('|')
      const group = violations.filter((violation) => violation.file === file && violation.rule === rule)
      const selectors = {}
      for (const violation of group) selectors[violation.selector] = (selectors[violation.selector] ?? 0) + 1
      return {
        file,
        rule,
        count: group.length,
        selectors,
        reason: 'fixture reason',
        owner: 'fixture',
        retireWhen: 'fixture retirement',
      }
    }),
  }
}

/** Every rule id the guard owns, in the order the module documents them. */
const RULE_IDS = [
  'raw-color',
  'radius',
  'font-weight',
  'important',
  'dsw-token',
  'bare-hover',
  'reduced-motion',
  'focus-visible',
]

// ---------------------------------------------------------------------------
// scope
// ---------------------------------------------------------------------------

test('scope: a style module is a *_CSS assignment even when its value is concatenated', () => {
  assert.equal(isStyleModule('src/client/a-styles.ts', 'export const A_CSS = `\n.x { color: var(--a) }\n`'), true)
  assert.equal(
    isStyleModule('src/client/b-styles.ts', 'import { S } from "./s.ts"\nexport const B_CSS = S + `\n.x { color: var(--a) }\n`'),
    true,
    'the panel and work-item sheets prefix the shared component sheet, so the value is a concatenation',
  )
  assert.equal(isStyleModule('src/client/theme.ts', 'export const THEME_CSS = ["a", "b"].join("\n")\n'), false)
  assert.equal(isStyleModule('src/client/c.tsx', 'export const C_CSS = `x { color: var(--a) }`'), false)
  assert.equal(isStyleModule('src/client/d.ts', 'export const label = 1\n'), false)
})

// ---------------------------------------------------------------------------
// rule 1: raw colour values
// ---------------------------------------------------------------------------

test('raw-color: hex, rgb(), hsl() and named colours in a value position are rejected', () => {
  for (const value of ['#101828', '#fff', 'rgb(16 24 40)', 'rgba(16, 24, 40, 0.5)', 'hsl(0 0% 0%)', 'white', 'black']) {
    const violations = styleModule(`.cw-x { color: ${value}; }`)
    assert.deepEqual(violations.map((violation) => violation.rule), ['raw-color'], value)
    assert.ok(violations[0].declaration.startsWith('color: '), violations[0].declaration)
  }
})

test('raw-color: a var() fallback and a token file are allowed', () => {
  assert.deepEqual(styleModule('.cw-x { color: var(--dsw-alias-label-primary, #101828); }'), [])
  assert.deepEqual(styleModule('.cw-x { color: var(--dsw-alias-label-primary, rgba(0, 0, 0, .4)); }'), [])
  assert.deepEqual(
    styleModule('.cw-x { color: #101828; }', 'src/client/tokens.ts'),
    [],
    'a tokens.ts file owns raw values by definition',
  )
  assert.deepEqual(
    styleModule('.cw-x { color: #101828; }', 'src/client/theme.ts'),
    [],
    'a theme.ts file owns raw values by definition too',
  )
  assert.deepEqual(
    styleModule('.cw-x { border-radius: 6px; }', 'src/client/theme.ts').map((violation) => violation.rule),
    ['radius'],
    'a token file is exempt from raw colours only',
  )
})

// ---------------------------------------------------------------------------
// rule 2: arbitrary radius
// ---------------------------------------------------------------------------

test('radius: every non-token literal is rejected and token references pass', () => {
  for (const value of ['6px', '999px', '50%', '4px', '0 8px 8px 0']) {
    const violations = styleModule(`.cw-x { border-radius: ${value}; }`)
    assert.deepEqual(violations.map((violation) => violation.rule), ['radius'], value)
  }
  assert.deepEqual(styleModule('.cw-x { border-radius: var(--dsw-radius-sm); }'), [])
  assert.deepEqual(styleModule('.cw-x { border-radius: var(--cwi-radius) 0 0 var(--cwi-radius); }'), [])
  assert.deepEqual(styleModule('.cw-x { border-radius: 0; }'), [], 'a reset is not a design value')
})

// ---------------------------------------------------------------------------
// rule 3: font weight above 500 (plan C3)
// ---------------------------------------------------------------------------

test('font-weight: anything above 500 is rejected and 500 or below passes', () => {
  for (const value of ['501', '600', '650', '700', '750', '800', 'bold', 'bolder']) {
    assert.deepEqual(
      styleModule(`.cw-x { font-weight: ${value}; }`).map((violation) => violation.rule),
      ['font-weight'],
      value,
    )
  }
  for (const value of ['300', '400', '500', 'normal', 'lighter', 'var(--dsh-content-weight)']) {
    assert.deepEqual(styleModule(`.cw-x { font-weight: ${value}; }`), [], value)
  }
})

// ---------------------------------------------------------------------------
// rule 4: !important and host-namespace token definitions (plan C5, C6)
// ---------------------------------------------------------------------------

test('important: any !important declaration is rejected', () => {
  const violations = styleModule('.cw-x { color: var(--a) !important; }')
  assert.deepEqual(violations.map((violation) => violation.rule), ['important'])
  assert.deepEqual(styleModule('.cw-x { color: var(--a); }'), [])
})

test('dsw-token: defining a host-namespace name is rejected while using one is not', () => {
  const violations = styleModule('.cw-x { --dsw-alias-new: var(--a); }')
  assert.deepEqual(violations.map((violation) => violation.rule), ['dsw-token'])
  assert.equal(violations[0].declaration, '--dsw-alias-new: var(--a)')
  assert.deepEqual(styleModule('.cw-x { --cwk-ink: var(--dsw-alias-label-primary, #101828); }'), [])
})

// ---------------------------------------------------------------------------
// rule 5: bare :hover
// ---------------------------------------------------------------------------

test('bare-hover: hover without a focus counterpart is rejected, paired and shared rings pass', () => {
  const bare = styleModule('.cw-x:hover { background: var(--a) }')
  assert.deepEqual(bare.map((violation) => violation.rule), ['bare-hover'])
  assert.equal(bare[0].selector, '.cw-x:hover')

  assert.deepEqual(
    styleModule('.cw-x:hover { background: var(--a) }\n.cw-x:focus-visible { outline: 2px solid var(--a) }'),
    [],
  )
  assert.deepEqual(
    styleModule('.cw-root :focus-visible { outline: 2px solid var(--a) }\n.cw-x:hover { background: var(--b) }'),
    [],
    'a shared container focus ring already reaches every focusable descendant',
  )
  assert.deepEqual(
    styleModule('.cw-root :focus-within { outline: 2px solid var(--a) }\n.cw-x:hover { background: var(--b) }'),
    [],
    'a shared :focus-within ring counts as well',
  )
})

// ---------------------------------------------------------------------------
// rule 4: prefers-reduced-motion
// ---------------------------------------------------------------------------

test('reduced-motion: motion without the reduce branch is rejected and a reduce block satisfies it', () => {
  const bare = styleModule('.cw-x { transition: background-color 120ms ease; }')
  assert.deepEqual(bare.map((violation) => violation.rule), ['reduced-motion'])
  assert.equal(bare[0].line, 2)

  assert.deepEqual(
    styleModule('.cw-x { transition: background-color 120ms ease; animation: cw 1s }\n@media (prefers-reduced-motion: reduce) { .cw-x { transition: none; animation: none } }'),
    [],
  )
  assert.deepEqual(styleModule('.cw-x { transition: none; }'), [], 'a reset asks for no motion')
  assert.deepEqual(styleModule('.cw-x { color: var(--a) }'), [], 'a module without motion needs no branch')
})

// ---------------------------------------------------------------------------
// rule 5: focus-visible on interactive components
// ---------------------------------------------------------------------------

test('focus-visible: an interactive component must reference the ring, non-interactive files need not', () => {
  const violations = componentViolations('src/client/ui/button.tsx', 'export const B = () => <button onClick={go}>x</button>\n')
  assert.deepEqual(violations.map((violation) => violation.rule), ['focus-visible'])
  assert.equal(violations[0].file, 'src/client/ui/button.tsx')

  const ownCss = 'const S = `.cwk-btn:focus-visible { outline: 2px solid var(--a) }`\n'
    + 'export const B = () => <button className="cwk-btn" onClick={go}>x</button>\n'
  assert.deepEqual(componentViolations('src/client/ui/button.tsx', ownCss), [], 'a real focus rule in the file counts')

  const commentOnly = '// the caller owns :focus-visible for this button\n'
    + 'export const B = () => <button onClick={go}>x</button>\n'
  assert.deepEqual(
    componentViolations('src/client/ui/button.tsx', commentOnly).map((violation) => violation.rule),
    ['focus-visible'],
    'mentioning focus-visible in prose is not a ring',
  )

  const emptyRule = 'const S = `.cwk-btn:focus-visible { }`\n'
    + 'export const B = () => <button className="cwk-btn" onClick={go}>x</button>\n'
  assert.deepEqual(
    componentViolations('src/client/ui/button.tsx', emptyRule).map((violation) => violation.rule),
    ['focus-visible'],
    'an empty focus block is not a ring',
  )
  assert.deepEqual(componentViolations('src/client/ui/card.tsx', 'export const C = () => <div className="cw-card" />\n'), [])
})

test('focus-visible: a hardcoded class counts when the component layer styles its ring', () => {
  const source = 'export const B = ({ onClick }: { onClick: () => void }) => <button className="cwk-btn" onClick={onClick}>x</button>\n'
  assert.deepEqual(
    componentViolations('src/client/ui/button.tsx', source, ['.cwk-btn:focus-visible']),
    [],
    'the ring lives in the component-layer stylesheet for the class the component emits',
  )
  const problems = componentViolations('src/client/ui/button.tsx', source)
  assert.deepEqual(problems.map((violation) => violation.rule), ['focus-visible'])
  assert.equal(problems[0].selector, '.cwk-btn')

  assert.deepEqual(
    componentViolations('src/client/ui/button.tsx', source, ['.cwk-btn-icon:focus-visible']),
    problems,
    'a longer class name is not a hit for .cwk-btn',
  )

  const wrapper = 'interface P { readonly className?: string }\nexport const B = ({ className }: P) => <button className={className} onClick={go}>x</button>\n'
  assert.deepEqual(
    componentViolations('src/client/ui/button.tsx', wrapper),
    [],
    'a generic wrapper forwards className, so the calling stylesheet owns the ring',
  )
})

// ---------------------------------------------------------------------------
// report shape and baseline ratchet
// ---------------------------------------------------------------------------

test('report: every violation carries file, line, rule, selector and declaration', () => {
  const violations = styleModule(
    '.a { color: #101828; border-radius: 6px; font-weight: 650; }\n'
    + '.b { transition: color 1s }\n.b:hover { color: #fff !important; --dsw-x: 1 }',
  )
  assert.deepEqual(
    [...new Set(violations.map((violation) => violation.rule))],
    ['raw-color', 'radius', 'font-weight', 'important', 'dsw-token', 'bare-hover', 'reduced-motion'],
  )
  for (const violation of violations) {
    assert.equal(typeof violation.file, 'string')
    assert.ok(Number.isInteger(violation.line) && violation.line >= 1)
    assert.ok(RULE_IDS.includes(violation.rule))
    assert.equal(typeof violation.declaration, 'string')
    assert.ok(violation.declaration.length > 0)
  }
  assert.equal(violations[0].line, 2, 'the same input reports the same line twice')
  assert.deepEqual(
    styleModule(
      '.a { color: #101828; border-radius: 6px; font-weight: 650; }\n'
      + '.b { transition: color 1s }\n.b:hover { color: #fff !important; --dsw-x: 1 }',
    ),
    violations,
    'the report is deterministic',
  )
})

test('ratchet: a frozen violation is green, a new one is red and names file:line and the fix', () => {
  const frozen = styleModule('.a { border-radius: 6px; }\n.b { border-radius: 8px; }')
  const baseline = fixtureBaseline(frozen)
  assert.deepEqual(baselineProblems(baseline, frozen), [])

  const extra = styleModule('.a { border-radius: 6px; }\n.b { border-radius: 8px; }\n.c { border-radius: 9px; }')
  const problems = baselineProblems(baseline, extra)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /src\/client\/fixture-styles\.ts:4 · radius/)
  assert.ok(problems[0].includes(RULES.radius), 'the fix text is part of the failure')
})

test('ratchet: a baseline count above the tree, a removed file and a wildcard entry are red', () => {
  const frozen = styleModule('.a { border-radius: 6px; }\n.b { border-radius: 8px; }')
  const baseline = fixtureBaseline(frozen)
  assert.ok(baselineProblems(baseline, styleModule('.a { border-radius: 6px; }')).some((problem) => problem.includes('lower the count')))
  assert.ok(
    baselineProblems(baseline, styleModule('.a { border-radius: 6px; }', 'src/client/renamed-styles.ts'))
      .some((problem) => problem.includes('matches nothing')),
  )
  const wildcard = {
    entries: [{ file: '*', rule: 'radius', count: 1, selectors: { '*': 1 }, reason: 'r', owner: 'o', retireWhen: 'w' }],
  }
  assert.ok(baselineProblems(wildcard, frozen).some((problem) => problem.includes('wildcards')))
})

test('ratchet: an entry without a reason, owner or retirement trigger is red', () => {
  const violations = styleModule('.a { border-radius: 6px; }')
  for (const field of ['reason', 'owner', 'retireWhen']) {
    const entries = [{
      file: 'src/client/fixture-styles.ts',
      rule: 'radius',
      count: 1,
      selectors: { '.a': 1 },
      reason: 'r',
      owner: 'o',
      retireWhen: 'w',
    }]
    delete entries[0][field]
    assert.ok(
      baselineProblems({ entries }, violations).some((problem) => problem.includes(`${field} is required`)),
      field,
    )
  }
})

test('ratchet: a new violation is reported at its own line, not at a frozen neighbour of the same rule', () => {
  const frozen = styleModule('.a { color: #101828; }')
  const baseline = fixtureBaseline(frozen)
  const withExtra = styleModule('.a { color: #101828; }\n.b { color: #b2ddff; }')
  const problems = baselineProblems(baseline, withExtra)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /fixture-styles\.ts:3 · raw-color · \.b · color: #b2ddff/, 'the inserted colour is named')
  assert.ok(!problems[0].includes('L2'), 'the frozen colour is not blamed')
})

test('ratchet: renaming a frozen selector is red and names the selector', () => {
  const frozen = styleModule('.a { border-radius: 6px; }')
  const baseline = fixtureBaseline(frozen)
  const renamed = styleModule('.z { border-radius: 6px; }')
  const problems = baselineProblems(baseline, renamed)
  assert.ok(problems.some((problem) => problem.includes('".a"') && problem.includes('matches nothing')))
  assert.ok(problems.some((problem) => problem.includes('.z') && problem.includes('new violation')))
})

// ---------------------------------------------------------------------------
// the tree the guard actually runs on
// ---------------------------------------------------------------------------

test('current tree: the guard passes under the committed baseline and reports its scope', () => {
  const { problems, report, baseline } = styleGuardProblems(root)
  assert.deepEqual(problems, [])
  assert.ok(report.modules.length >= 6, 'the style modules are read')
  assert.ok(report.modules.includes('src/client/styles.ts'), 'a concatenated panel sheet is still a style module')
  assert.ok(
    report.modules.includes('src/client/work-item/styles.ts'),
    'a concatenated work-item sheet is still a style module',
  )
  assert.deepEqual(report.modules, [...report.modules].sort(), 'the module list is deterministic')
  assert.ok(baseline.entries.length > 0)
  assert.equal(
    baseline.entries.reduce((total, entry) => total + entry.count, 0),
    report.violations.length,
    'the frozen count is exactly what the tree holds',
  )
})

test('committed baseline: every entry names a rule, a file, an owner and a retirement trigger', () => {
  const { baseline, error } = readBaseline(root)
  assert.equal(error, null)
  assert.equal(baseline.entries.length, 18)
  for (const entry of baseline.entries) {
    assert.ok(RULE_IDS.includes(entry.rule), entry.rule)
    assert.ok(entry.file.startsWith('src/client/'), entry.file)
    assert.ok(!entry.file.includes('*'))
    assert.equal(entry.owner, 'ui-replication')
    assert.ok(entry.reason.length > 40, `${entry.file}|${entry.rule} needs a concrete reason`)
    assert.ok(entry.retireWhen.length > 20, `${entry.file}|${entry.rule} needs a retirement trigger`)
    assert.ok(entry.samples.length > 0 && entry.samples.length <= 3)
    assert.ok(entry.samples.every((sample) => /^L\d+ /.test(sample)))
  }
})

test('committed baseline: it is the file this guard reads and it stays data, not prose', () => {
  const text = readFileSync(resolve(root, BASELINE_PATH), 'utf8')
  const parsed = JSON.parse(text)
  assert.equal(parsed.version, 1)
  assert.ok(parsed.why.includes('ratchet'))
  assert.equal(text.endsWith('\n'), true)
})

test('CLI: the guard can go red, naming file, line, rule and fix', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'cowork-ui-style-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  mkdirSync(join(temp, 'tools'))
  mkdirSync(join(temp, 'src', 'client'), { recursive: true })
  writeFileSync(join(temp, 'tools', 'check-ui-style.mjs'), readFileSync(script, 'utf8'))
  writeFileSync(join(temp, 'tools', 'ui-style-baseline.json'), JSON.stringify({ version: 1, entries: [] }))
  writeFileSync(join(temp, 'src', 'client', 'fixture-styles.ts'), 'export const CSS = `\n.cw-x { color: #101828; }\n`\n')
  const red = spawnSync(process.execPath, [join(temp, 'tools', 'check-ui-style.mjs')], { cwd: temp, encoding: 'utf8' })
  assert.equal(red.status, 1, red.stdout)
  assert.match(red.stdout, /src\/client\/fixture-styles\.ts:2 · raw-color/)
  assert.match(red.stdout, /#101828/)
  assert.match(red.stdout, /new violation/)
})

test('CLI: the guard passes on the current tree and prints its scope and ratchet data', () => {
  const ok = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, /ui-style-guard: ok/)
  assert.match(ok.stdout, /style modules/, 'the report prints what was checked')

  const printBaseline = spawnSync(process.execPath, [script, '--print-baseline'], { cwd: root, encoding: 'utf8' })
  assert.equal(printBaseline.status, 0, printBaseline.stderr)
  const regenerated = JSON.parse(printBaseline.stdout)
  assert.deepEqual(
    regenerated.entries.map((entry) => `${entry.file}|${entry.rule}|${entry.count}`),
    readBaseline(root).baseline.entries.map((entry) => `${entry.file}|${entry.rule}|${entry.count}`),
    'the ratchet data reproduces the committed baseline',
  )
  assert.equal(COMPONENT_ROOT, 'src/client/ui')
})
