import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyProfile,
  extractSourceEntry,
  findEntryBounds,
  parseEntry,
  parseYamlSubset,
  replaceEntry,
  semanticEqual,
} from '../../.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const script = join(root, '.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs')
const template = join(root, '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml')
const sourceEntry = extractSourceEntry(readFileSync(template, 'utf8'))

/** A profile fixture with entries on both sides of the managed entry. */
const FIXTURE = `# profile header stays here
- id: first
  config:
    value: 1

# keep this comment with the next entry
- id: agent-teams
  config:
    profiles: {}

- id: after
  name: after
  config:
    sentinel: keep
# trailing comment for after
`

/** Write one fixture into a fresh directory and return its path. */
function withProfile(text, run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-apply-profile-'))
  const path = join(directory, 'cordis.patch.yml')
  try {
    writeFileSync(path, text)
    return run(path, directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('install replaces only the managed entry and keeps later entries and comments', () => {
  withProfile(FIXTURE, (path) => {
    const before = readFileSync(path, 'utf8')
    const result = applyProfile({ profileFile: path, templatePath: template })
    assert.equal(result.status, 'installed')
    assert.ok(existsSync(result.backup ?? ''), 'install writes a backup first')
    const after = readFileSync(path, 'utf8')
    assert.ok(after.includes('# profile header stays here'))
    assert.ok(after.includes('- id: first\n  config:\n    value: 1'))
    assert.ok(after.includes('# keep this comment with the next entry'))
    const afterStart = after.indexOf('- id: after')
    const beforeStart = before.indexOf('- id: after')
    assert.ok(afterStart > 0 && beforeStart > 0)
    assert.equal(after.slice(afterStart), before.slice(beforeStart), 'the later entry and its trailing comment are byte-identical')
    assert.equal(applyProfile({ profileFile: path, templatePath: template, check: true }).status, 'consistent')
  })
})

test('check reports a semantic mismatch without writing', () => {
  const altered = sourceEntry.replace('    maxMembers: 8', '    maxMembers: 7')
  assert.notEqual(altered, sourceEntry)
  withProfile(`- id: before\n  config: {}\n\n- id: agent-teams\n${altered.split('\n').slice(1).join('\n')}\n\n- id: after\n  config: {}\n`, (path) => {
    const before = readFileSync(path, 'utf8')
    const check = applyProfile({ profileFile: path, templatePath: template, check: true })
    assert.equal(check.status, 'mismatch')
    assert.equal(readFileSync(path, 'utf8'), before, '--check never writes')
    assert.equal(existsSync(`${path}.bak-sync-${new Date().getFullYear()}`), false)
    const installed = applyProfile({ profileFile: path, templatePath: template })
    assert.equal(installed.status, 'installed')
    assert.ok(readFileSync(path, 'utf8').includes('- id: after'))
  })
})

test('semantic comparison ignores comments and key order but catches value changes', () => {
  const reformatted = sourceEntry
    .replace('    maxMembers: 8', '    # the cap lives here\n    maxMembers: 8 # members cap')
    .replace(/    slashCommand: true[^\n]*\n    promptSectionOrder: 117[^\n]*/u, '    promptSectionOrder: 117\n    slashCommand: true')
  assert.ok(reformatted.includes('    promptSectionOrder: 117\n    slashCommand: true'))
  assert.notEqual(reformatted, sourceEntry)
  withProfile(`- id: agent-teams\n${reformatted.split('\n').slice(1).join('\n')}\n`, (path) => {
    assert.equal(applyProfile({ profileFile: path, templatePath: template, check: true }).status, 'consistent')
  })
  const changed = sourceEntry.replace('    maxMembers: 8', '    maxMembers: 9')
  withProfile(`- id: agent-teams\n${changed.split('\n').slice(1).join('\n')}\n`, (path) => {
    assert.equal(applyProfile({ profileFile: path, templatePath: template, check: true }).status, 'mismatch')
  })
})

test('a missing managed entry is appended without touching existing entries', () => {
  withProfile('- id: only\n  config:\n    keep: yes\n', (path) => {
    const result = applyProfile({ profileFile: path, templatePath: template })
    assert.equal(result.status, 'installed')
    const after = readFileSync(path, 'utf8')
    assert.ok(after.startsWith('- id: only\n  config:\n    keep: yes'))
    assert.ok(after.includes('- id: agent-teams'))
    assert.equal(applyProfile({ profileFile: path, templatePath: template, check: true }).status, 'consistent')
  })
})

test('replaceEntry keeps a top-level comment that precedes the next entry', () => {
  const text = '- id: agent-teams\n  config: {}\n# next entry header\n- id: after\n  config: {}\n'
  const replaced = replaceEntry(text, '- id: agent-teams\n  config:\n    profiles: {}\n')
  assert.ok(replaced.includes('# next entry header\n- id: after\n  config: {}'))
  const bounds = findEntryBounds(replaced.split('\n'))
  assert.ok(bounds !== null)
  const tail = replaced.split('\n').slice(bounds.end).join('\n')
  assert.ok(tail.includes('# next entry header\n- id: after\n  config: {}'))
})

test('the source file must contain exactly one managed entry', () => {
  assert.throws(() => extractSourceEntry('- id: agent-teams\n  config: {}\n- id: agent-teams\n  config: {}\n'), /exactly one/u)
})

test('CLI --check exits 1 for a mismatch and 0 after install', () => {
  withProfile(FIXTURE, (path) => {
    const before = spawnSync(process.execPath, [script, '--profile-file', path, '--check'], { cwd: root, encoding: 'utf8' })
    assert.equal(before.status, 1)
    assert.match(before.stdout, /mismatch:/u)
    const install = spawnSync(process.execPath, [script, '--profile-file', path], { cwd: root, encoding: 'utf8' })
    assert.equal(install.status, 0)
    assert.match(install.stdout, /installed:/u)
    const after = spawnSync(process.execPath, [script, '--profile-file', path, '--check'], { cwd: root, encoding: 'utf8' })
    assert.equal(after.status, 0)
    assert.match(after.stdout, /consistent:/u)
  })
})

test('installed entry parses back to the source value', () => {
  withProfile(FIXTURE, (path) => {
    applyProfile({ profileFile: path, templatePath: template })
    const installed = readFileSync(path, 'utf8')
    const bounds = findEntryBounds(installed.split('\n'))
    assert.ok(bounds !== null)
    const span = installed.split('\n').slice(bounds.begin, bounds.end).join('\n')
    assert.equal(semanticEqual(span, sourceEntry), true)
  })
})

test('parseYamlSubset unquotes single- and double-quoted keys in block and flow mappings', () => {
  const block = [
    '"fallback":',
    '  provider: deepseek-account',
    "'profile':",
    '  "members":',
    '    - "provider": deepseek-account',
    "      'model': deepseek-flash",
  ].join('\n')
  assert.deepEqual(parseYamlSubset(block), {
    fallback: { provider: 'deepseek-account' },
    profile: { members: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] },
  })
  assert.deepEqual(parseYamlSubset(`{ "fallback": { 'provider': 'deepseek-account' }, 'k': [1, 2] }`), {
    fallback: { provider: 'deepseek-account' },
    k: [1, 2],
  })
  assert.deepEqual(parseYamlSubset('{"fallback":{"provider":"deepseek-account"}}'), {
    fallback: { provider: 'deepseek-account' },
  })
  assert.deepEqual(parseYamlSubset('"a\\"b": 1\n\'a\'\'b\': 2\n'), { 'a"b': 1, "a'b": 2 })
})

test('parseYamlSubset rejects duplicate keys across plain and quoted forms', () => {
  assert.throws(() => parseYamlSubset('fallback: 1\n"fallback": 2\n'), /duplicate key "fallback"/u)
  assert.throws(() => parseYamlSubset("'a': { b: 1 }\n\"a\": 2\n"), /duplicate key "a"/u)
  assert.throws(() => parseYamlSubset('{ fallback: 1, "fallback": 2 }'), /duplicate key "fallback" in flow mapping/u)
  assert.throws(() => parseYamlSubset('- name: a\n  "name": b\n'), /duplicate key "name"/u)
})

test('parseYamlSubset rejects unparseable or ambiguous key syntax', () => {
  for (const text of [
    '"fallback" extra: 1\n',
    "'fallback' extra: 1\n",
    'bad\'key\': 1\n',
    'fallback: 1\n"": 2\n',
    '? fallback\n: 1\n',
    '{ "fallback" extra: 1 }',
  ]) {
    assert.throws(() => parseYamlSubset(text), /key|mapping/u)
  }
})

test('the current profile source parses without duplicates and semantic equality stays stable', () => {
  const parsed = parseEntry(sourceEntry)
  assert.equal(parsed.id, 'agent-teams')
  assert.equal(parsed.config.memberLlmProvider, 'deepseek-account')
  assert.ok(parsed.config.profiles['impl-review'], 'impl-review profile is missing')
  assert.equal(parsed.config.fallback, undefined)
  assert.equal(semanticEqual(sourceEntry, sourceEntry), true)
})

test('installing the current source entry keeps the exact replacement output', () => {
  withProfile(FIXTURE, (path) => {
    const before = readFileSync(path, 'utf8')
    const result = applyProfile({ profileFile: path, templatePath: template })
    assert.equal(result.status, 'installed')
    assert.equal(readFileSync(path, 'utf8'), replaceEntry(before, sourceEntry))
    assert.equal(applyProfile({ profileFile: path, templatePath: template, check: true }).status, 'consistent')
  })
})
