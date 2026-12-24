import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseReviewMarker } from '../../scripts/ci/review-verdict.mjs'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { binaryDiffSha } from '../../scripts/lib/identity.mjs'
import { collectVerdictMarker, renderVerdictMarker } from '../../scripts/review/verdict-marker.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const markerScript = resolve(root, 'scripts/review/verdict-marker.mjs')

/**
 * The marker generator is the reviewer's only writer of the reviewed identity,
 * so these tests run it against real temporary repositories: the head, the merge
 * base, and the diff SHA-256 must come from git, not from a mock of the thing
 * a reviewer measures.
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function withRepo(fn) {
  const repo = mkdtempSync(join(tmpdir(), 'cowork-verdict-marker-'))
  try {
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.email', 'review@example.invalid'])
    git(repo, ['config', 'user.name', 'Verdict Marker Test'])
    writeFileSync(join(repo, 'tracked.txt'), 'base\n')
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({
      private: true,
      scripts: { 'dev:review-marker': `node ${JSON.stringify(markerScript)}` },
    }, null, 2)}\n`)
    git(repo, ['add', 'tracked.txt', '.gitignore', 'package.json'])
    git(repo, ['commit', '-q', '-m', 'base'])
    return fn(repo, git(repo, ['rev-parse', 'HEAD']))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

function runMarker(repo, args) {
  return spawnSync(process.execPath, [markerScript, ...args], { cwd: repo, encoding: 'utf8' })
}

test('dev:review-marker prints one v2 marker that parses back to the reviewed identity', () => {
  withRepo((repo, base) => {
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git(repo, ['add', 'feature.txt'])
    git(repo, ['commit', '-q', '-m', 'feature'])
    const head = git(repo, ['rev-parse', 'HEAD'])

    // The npm entry path is the documented command; the fixture package.json
    // wires the same script name to the repository file under test.
    const stdout = execFileSync(
      'npm',
      ['run', '--silent', 'dev:review-marker', '--', '--base', baseBranch, '--verdict', 'pass', '--model', 'test-model'],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    assert.equal(stdout.endsWith('\n'), true)
    assert.equal(stdout.trimEnd().includes('\n'), false, 'stdout must be exactly one line')

    assert.deepEqual(
      parseReviewMarker({ state: 'commented', commitId: head, body: stdout, headSha: head, requireV2: true }),
      {
        markerVersion: 'v2',
        headSha: head,
        baseSha: base,
        diffSha: binaryDiffSha(repo, base, head),
        verdict: 'pass',
        reviewer: 'agentteam',
        model: 'test-model',
      },
    )
    assert.equal(git(repo, ['status', '--porcelain']), '')
  })
})

test('dev:review-marker binds the merge base, not an advanced base tip', () => {
  withRepo((repo, base) => {
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git(repo, ['add', 'feature.txt'])
    git(repo, ['commit', '-q', '-m', 'feature'])
    const head = git(repo, ['rev-parse', 'HEAD'])

    git(repo, ['checkout', '-q', baseBranch])
    writeFileSync(join(repo, 'main-advance.txt'), 'main\n')
    git(repo, ['add', 'main-advance.txt'])
    git(repo, ['commit', '-q', '-m', 'main advance'])
    const advancedTip = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['checkout', '-q', 'feature'])

    const fields = collectVerdictMarker(['--base', baseBranch, '--verdict', 'needs_revision', '--model', 'reviewer-model'], repo)
    assert.equal(fields.baseSha, base)
    assert.equal(fields.headSha, head)
    assert.equal(fields.diffSha, binaryDiffSha(repo, base, head))
    assert.notEqual(fields.diffSha, binaryDiffSha(repo, advancedTip, head))
    assert.equal(fields.reviewer, 'agentteam')
    assert.match(fields.marker, new RegExp(`^<!-- review-verdict:v2 head=${head} base=${base} diffSha=${fields.diffSha}`))
    assert.match(fields.marker, /verdict=needs_revision reviewer=agentteam model=reviewer-model -->$/)
  })
})

test('dev:review-marker and the gate artifact keep one diff identity under another diff.algorithm', () => {
  withRepo((repo, base) => {
    git(repo, ['config', 'diff.algorithm', 'histogram'])
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git(repo, ['add', 'feature.txt'])
    git(repo, ['commit', '-q', '-m', 'feature'])
    const head = git(repo, ['rev-parse', 'HEAD'])

    const fields = collectVerdictMarker(['--base', baseBranch, '--verdict', 'pass', '--model', 'test-model'], repo)
    const artifact = collectGateArtifact(['--base', baseBranch, '--head', head], repo)
    assert.equal(fields.baseSha, base)
    assert.equal(fields.diffSha, artifact.diff.sha256)
    assert.equal(fields.diffSha, binaryDiffSha(repo, base, head))
  })
})

test('dev:review-marker refuses staged, unstaged, and untracked changes', () => {
  withRepo((repo, base) => {
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFileSync(join(repo, 'feature.txt'), 'feature\n')
    git(repo, ['add', 'feature.txt'])
    git(repo, ['commit', '-q', '-m', 'feature'])
    const markerArgs = ['--base', base, '--verdict', 'pass', '--model', 'test-model']

    writeFileSync(join(repo, 'staged.txt'), 'staged\n')
    git(repo, ['add', 'staged.txt'])
    const staged = runMarker(repo, markerArgs)
    assert.notEqual(staged.status, 0)
    assert.doesNotMatch(staged.stdout, /review-verdict:v2/)
    assert.match(staged.stderr, /worktree is not clean/)
    assert.match(staged.stderr, /staged: staged\.txt/)
    git(repo, ['reset', '-q'])
    rmSync(join(repo, 'staged.txt'))

    writeFileSync(join(repo, 'tracked.txt'), 'unstaged\n')
    const unstaged = runMarker(repo, markerArgs)
    assert.notEqual(unstaged.status, 0)
    assert.doesNotMatch(unstaged.stdout, /review-verdict:v2/)
    assert.match(unstaged.stderr, /unstaged: tracked\.txt/)
    git(repo, ['checkout', '-q', '--', 'tracked.txt'])

    writeFileSync(join(repo, 'untracked.txt'), 'untracked\n')
    const untracked = runMarker(repo, markerArgs)
    assert.notEqual(untracked.status, 0)
    assert.doesNotMatch(untracked.stdout, /review-verdict:v2/)
    assert.match(untracked.stderr, /untracked: untracked\.txt/)
    rmSync(join(repo, 'untracked.txt'))

    // A gitignored file is not part of the reviewed head and must not block.
    writeFileSync(join(repo, 'ignored.txt'), 'ignored\n')
    const clean = runMarker(repo, markerArgs)
    assert.equal(clean.status, 0, clean.stderr)
    assert.equal(clean.stdout.trimEnd().split('\n').length, 1)
  })
})

test('dev:review-marker rejects a missing base, an unknown verdict, and an unusable model', () => {
  withRepo((repo, base) => {
    assert.throws(() => renderVerdictMarker([], repo), /--base/)
    assert.throws(() => renderVerdictMarker(['--base', base, '--verdict', 'lgtm', '--model', 'm'], repo), /--verdict/)
    assert.throws(() => renderVerdictMarker(['--base', base, '--verdict', 'pass'], repo), /--model/)
    assert.throws(() => renderVerdictMarker(['--base', base, '--verdict', 'pass', '--model', 'two words'], repo), /--model/)
    assert.throws(() => renderVerdictMarker(['--base', 'does-not-exist', '--verdict', 'pass', '--model', 'm'], repo), /git|resolve/)
  })
})

test('the repository wires the documented npm script to the generator', () => {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(packageJson.scripts['dev:review-marker'], 'node scripts/review/verdict-marker.mjs')
})
