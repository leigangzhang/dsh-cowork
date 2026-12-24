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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
