/**
 * The visual lane's contract test: it fails when the darwin screenshot channel
 * is no longer reachable from `pr`/`heavy`/`record`, when the tolerance or snapshot
 * path drifts, when a baseline becomes tracked, or when the client surface
 * stops asking for the lane.
 *
 * The pixel cases are the synthetic counterexamples from
 * `visual-lane.mjs`, kept here so `npm test` exercises the tolerance rule on
 * every platform; `npm run check:rules-self-test` runs the same cases as negative
 * controls that must go red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { chromium } from '@playwright/test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  MAX_DIFF_PIXEL_RATIO,
  SNAPSHOT_TEMPLATE,
  pixelDiffRatio,
  syntheticFrame,
  visualLaneInputs,
  visualLaneProblems,
} from './visual-lane.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('the visual lane is wired into pr, heavy, nightly, and record for darwin', () => {
  assert.deepEqual(visualLaneProblems(visualLaneInputs(root)), [])
})

test('the lane keeps the 0.2% tolerance and the per-spec darwin template', () => {
  const input = visualLaneInputs(root)
  assert.match(input.configText, new RegExp(`maxDiffPixelRatio:\\s*${String(MAX_DIFF_PIXEL_RATIO)}`, 'u'))
  assert.ok(input.configText.includes(SNAPSHOT_TEMPLATE))
  assert.ok(SNAPSHOT_TEMPLATE.includes('__screenshots__'))
})

test('a synthetic one-pixel offset is above the lane diff ratio', () => {
  const base = syntheticFrame(160, 100)
  const shifted = syntheticFrame(160, 100, 1)
  assert.ok(pixelDiffRatio(base, shifted, 160) > MAX_DIFF_PIXEL_RATIO)
})

test('identical frames stay below the lane diff ratio', () => {
  const base = syntheticFrame(160, 100)
  const copy = syntheticFrame(160, 100)
  assert.equal(pixelDiffRatio(base, copy, 160), 0)
})

test('the visual harness documents the targeted filters and rejects an unknown spec', () => {
  const help = spawnSync(process.execPath, ['tests/visual/harness/run.mjs', '--help'], { cwd: root, encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /--spec/u)
  assert.match(help.stdout, /--grep/u)
  assert.match(help.stdout, /--detail/u)
  const missing = spawnSync(process.execPath, ['tests/visual/harness/run.mjs', '--spec', 'absent.spec.ts'], { cwd: root, encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /unknown visual spec/u)
})


/** Whether a process or process group with this pid still exists. */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Wait until a pid disappears, bounded so a leak fails the test. */
async function gone(pid, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return !alive(pid)
}

test('the visual runner keeps its harness in the gate process group and terminates it with the group', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'visual-runner-group-'))
  const fixtureServer = join(dir, 'server.mjs')
  await writeFile(fixtureServer, `import { createServer } from 'node:http'
const port = Number(process.env.VISUAL_HARNESS_PORT)
const server = createServer((_request, response) => { response.writeHead(200); response.end('ok') })
server.listen(port, '127.0.0.1')
`)
  const runnerUrl = pathToFileURL(resolve(root, 'tests/visual/harness/run.mjs')).href
  const parentScript = join(dir, 'parent.mjs')
  await writeFile(parentScript, `import { pickFreePort, startHarnessServer } from ${JSON.stringify(runnerUrl)}
const port = await pickFreePort()
const server = await startHarnessServer(port, { script: ${JSON.stringify(fixtureServer)} })
console.log(\`CHILD=\${String(server.child.pid)}\`)
setInterval(() => {}, 1000)
`)
  const parent = spawn(process.execPath, [parentScript], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childPid
  try {
    childPid = await new Promise((resolveChild, rejectChild) => {
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => rejectChild(new Error(`parent did not report its child: ${stdout} ${stderr}`)), 10_000)
      parent.stdout.setEncoding('utf8')
      parent.stderr.setEncoding('utf8')
      parent.stderr.on('data', (chunk) => { stderr += chunk })
      parent.stdout.on('data', (chunk) => {
        stdout += chunk
        const match = /CHILD=(\d+)/u.exec(stdout)
        if (match !== null) {
          clearTimeout(timer)
          resolveChild(Number(match[1]))
        }
      })
      parent.once('exit', (code) => {
        if (!/CHILD=/.test(stdout)) {
          clearTimeout(timer)
          rejectChild(new Error(`parent exited ${String(code)}: ${stderr}`))
        }
      })
    })
    assert.equal(alive(childPid), true)
    process.kill(-parent.pid, 'SIGTERM')
    assert.equal(await gone(parent.pid), true)
    assert.equal(await gone(childPid), true, 'the harness child must exit when the gate process group is terminated')
  } finally {
    if (parent.pid !== undefined && alive(-parent.pid)) {
      try { process.kill(-parent.pid, 'SIGKILL') } catch { /* already gone */ }
    }
    if (childPid !== undefined && alive(childPid)) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* already gone */ }
    }
    await rm(dir, { recursive: true, force: true })
  }
  const runnerSource = await readFile(resolve(root, 'tests/visual/harness/run.mjs'), 'utf8')
  const configSource = await readFile(resolve(root, 'tests/visual/playwright.config.ts'), 'utf8')
  assert.match(runnerSource, /VISUAL_HARNESS_EXTERNAL_SERVER: '1'/u)
  assert.match(runnerSource, /startHarnessServer\(/u)
  assert.match(configSource, /VISUAL_HARNESS_EXTERNAL_SERVER/u)
})

const node = process.execPath

/** load the real visual config object through the test TypeScript hook. */
function loadVisualConfig(externalServer = true) {
  const hook = pathToFileURL(resolve(root, 'tests/support/ts-hook.mjs')).href
  const config = pathToFileURL(resolve(root, 'tests/visual/playwright.config.ts')).href
  const loaded = spawnSync(process.execPath, [
    '--import', hook,
    '--input-type=module',
    '-e', `const m = await import(${JSON.stringify(config)}); console.log(JSON.stringify(m.default))`,
  ], { cwd: root, encoding: 'utf8', env: { ...process.env, VISUAL_HARNESS_EXTERNAL_SERVER: externalServer ? '1' : '0' } })
  assert.equal(loaded.status, 0, loaded.stderr)
  return JSON.parse(loaded.stdout)
}

test('the visual config disables the built-in webServer only in external-server mode', () => {
  assert.equal(loadVisualConfig(true).webServer, undefined)
  assert.equal(loadVisualConfig(false).webServer?.command, 'node harness/server.mjs')
})

test('the visual config never writes baselines implicitly and keeps the explicit update command', async () => {
  const config = loadVisualConfig()
  assert.equal(config.updateSnapshots, 'none')
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['dev:visual-update'], 'node tests/visual/harness/run.mjs --update')
  const runner = await readFile(resolve(root, 'tests/visual/harness/run.mjs'), 'utf8')
  assert.match(runner, /if \(options\.update\) args\.push\('--update-snapshots'\)/u)
  assert.doesNotMatch(runner, /args\.push\('--update-snapshots'\)\s*\n\s*\}\s*\n\s*if \(options\.grep/u)
})

test('an empty visual baseline set fails before any gate process starts on darwin', async () => {
  const { assertVisualBaselinesReady, localVisualBaselinePngs } = await import('../../tools/gates/scheduler.mjs')
  assert.equal(typeof assertVisualBaselinesReady, 'function', 'scheduler must expose the preflight check')
  const dir = await mkdtemp(join(tmpdir(), 'visual-baseline-preflight-'))
  try {
    await writeFile(join(dir, 'README.md'), '# fixture\n')
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    await writeFile(join(dir, '.gitignore'), 'tests/visual/__screenshots__/\n')
    spawnSync('git', ['add', 'README.md', '.gitignore'], { cwd: dir })
    spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: dir, encoding: 'utf8' })
    const visualGates = [{ id: 'test-visual' }]
    assert.equal(localVisualBaselinePngs(dir).length, 0)
    assert.throws(
      () => assertVisualBaselinesReady({ cwd: dir, gates: visualGates, platform: 'darwin' }),
      (error) => error.message.includes('tests/visual/__screenshots__') && error.message.includes('main checkout'),
      'the preflight failure must name the sync source',
    )
    assert.doesNotThrow(() => assertVisualBaselinesReady({ cwd: dir, gates: visualGates, platform: 'linux' }))
    assert.doesNotThrow(() => assertVisualBaselinesReady({ cwd: dir, gates: [{ id: 'other' }], platform: 'darwin' }))

    const partialDir = join(dir, 'tests', 'visual', '__screenshots__', 'shell.spec.ts')
    await mkdir(partialDir, { recursive: true })
    const existing = join(partialDir, 'shell-darwin.png')
    await writeFile(existing, Buffer.from([1, 2, 3, 4]))
    const before = await readFile(existing)
    assert.doesNotThrow(() => assertVisualBaselinesReady({ cwd: dir, gates: visualGates, platform: 'darwin' }))
    assert.deepEqual(await readFile(existing), before, 'the preflight must not rewrite existing baselines')

    const marker = join(dir, 'gate-ran.txt')
    const markerScript = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran')`
    const gate = {
      id: 'test-visual', label: 'visual', command: node, args: ['-e', markerScript], env: {},
      needs: [], after: [], resource: null, exclusive: false, reach: [], inputs: [], reuse: 'never',
      requiresBuild: false, shards: 0, allowFailure: false, testGate: true, retries: 0, retryReason: null,
      releaseLane: null, base: 'none', cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
    }
    const graph = { gates: [gate], modes: { quick: ['test-visual'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
    const emptyDir = await mkdtemp(join(tmpdir(), 'visual-baseline-empty-'))
    try {
      await writeFile(join(emptyDir, 'README.md'), '# fixture\n')
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: emptyDir })
      await writeFile(join(emptyDir, '.gitignore'), 'tests/visual/__screenshots__/\n')
      spawnSync('git', ['add', 'README.md', '.gitignore'], { cwd: emptyDir })
      spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: emptyDir, encoding: 'utf8' })
      if (process.platform === 'darwin') {
        await assert.rejects(
          runGates({ graph, mode: 'quick', cwd: emptyDir, base: 'HEAD', log: () => {} }),
          /visual baselines are missing/u,
        )
        assert.equal(existsSync(marker), false, 'the visual gate started even though no local baseline exists')
      }
    } finally {
      await rm(emptyDir, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a partial baseline set fails on the missing path and leaves existing baselines byte-identical', { skip: !existsSync(chromium.executablePath()), timeout: 30_000 }, async () => {
  const actual = loadVisualConfig()
  const dir = await mkdtemp(join(tmpdir(), 'visual-partial-baseline-'))
  try {
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir')
    await mkdir(join(dir, '__screenshots__'), { recursive: true })
    await writeFile(join(dir, 'package.json'), '{"name":"visual-fixture","type":"module"}\n')
    const config = {
      testDir: '.',
      snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
      reporter: [['list']],
      use: { browserName: 'chromium' },
      expect: actual.expect,
      ...(actual.updateSnapshots === undefined ? {} : { updateSnapshots: actual.updateSnapshots }),
    }
    await writeFile(join(dir, 'playwright.config.mjs'), `export default ${JSON.stringify(config)}\n`)
    await writeFile(join(dir, 'sample.spec.mjs'), [
      "import { test, expect } from '@playwright/test'",
      "test('existing baseline stays unchanged', async ({ page }) => {",
      "  await page.setContent('<body style=\"background: rgb(1,2,3)\">x</body>')",
      "  await expect(page).toHaveScreenshot('existing.png')",
      '})',
      "test('missing baseline fails with its path', async ({ page }) => {",
      "  await page.setContent('<body style=\"background: rgb(1,2,3)\">x</body>')",
      "  await expect(page).toHaveScreenshot('missing.png')",
      '})',
      '',
    ].join('\n'))
    const existing = join(dir, '__screenshots__', 'existing.png')
    const before = Buffer.from([1, 2, 3, 4, 5])
    await writeFile(existing, before)
    const result = spawnSync(process.execPath, [
      join(root, 'node_modules', '@playwright', 'test', 'cli.js'),
      'test',
      '--config', join(dir, 'playwright.config.mjs'),
    ], { cwd: dir, encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    const output = `${result.stdout}\n${result.stderr}`
    assert.match(output, /A snapshot doesn't exist at .*missing\.png/u)
    assert.deepEqual(await readFile(existing), before, 'an existing baseline must stay byte-identical')
    assert.equal(existsSync(join(dir, '__screenshots__', 'missing.png')), false, 'a check must never write a missing baseline')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
