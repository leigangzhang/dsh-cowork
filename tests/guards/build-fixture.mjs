import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildArtifact } from '../../scripts/build/build-artifact.mjs'
import { createBuildRun, writeBuildReceipt } from '../../scripts/lib/build-record.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export function fixtureInputs(cwd) {
  for (const name of ['src', 'scripts/build', 'scripts/lib']) mkdirSync(join(cwd, name), { recursive: true })
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.client.json', 'README.md', 'LICENSE', 'cordis.patch.yml', 'scripts/lib/build-record.mjs', 'scripts/lib/pack-artifact.mjs']) {
    if (!existsSync(join(cwd, name))) writeFileSync(join(cwd, name), name.endsWith('.json') ? '{}' : 'fixture')
  }
  if (!existsSync(join(cwd, 'node_modules'))) symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'))
  if (!existsSync(join(cwd, '.git'))) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd })
  }
}

export function fixtureCompile({ cwd, lib, mode }) {
  mkdirSync(join(lib, 'types'), { recursive: true })
  const data = existsSync(join(cwd, 'inputs/data.txt')) ? readFileSync(join(cwd, 'inputs/data.txt')) : mode
  for (const file of ['index.js', 'types/index.d.ts', 'client.js', 'client.codemirror.js', 'client.excalidraw.js', 'client.pele.js']) {
    writeFileSync(join(lib, file), data)
    if (mode === 'measurement' && file.startsWith('client.')) writeFileSync(join(lib, file + '.map'), '{}')
  }
}

export async function fixtureBuild(cwd, runId, mode = 'measurement') {
  fixtureInputs(cwd)
  const build = await buildArtifact({ cwd, mode, compile: fixtureCompile, gateRun: runId, runId: mode === 'release' ? runId : null })
  return build
}

export async function fixtureRecord(cwd, runId) {
  createBuildRun(cwd, runId)
  const measurement = await fixtureBuild(cwd, runId)
  const release = await fixtureBuild(cwd, runId, 'release')
  for (const gate of ['check-transcripts', 'test-budget']) writeBuildReceipt(cwd, runId, gate, measurement)
  return { measurement, release }
}
