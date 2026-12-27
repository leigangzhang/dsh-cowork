import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  CONFLICT_RULE_VERSION,
  FOLD_RULE_VERSION,
  PathLeaseError,
  addMinutes,
  assertBaseRef,
  assertNodeVersion,
  checkSymlinkFindings,
  foldPath,
  nowIso,
  parseRequestPath,
  parseRequestPaths,
  pathCoveredByLease,
  pathsConflict,
  readChangesForCheck,
  sanitizeText,
  segmentPrefixConflict,
  uncoveredChanges,
} from '../../tools/path-lease/paths.mjs'

const TMP_REAL = realpathSync(tmpdir())
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:10:00.000Z'
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: null,
  GIT_TERMINAL_PROMPT: '0',
}

/** Create a temporary directory under the real tmpdir and register cleanup. */
function tmpDir(t, prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  assert.ok(path.startsWith(TMP_REAL))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** Run a git command in a working directory and assert a clean exit. */
function runGit(cwd, args, env = GIT_ENV) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env })
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed: ${result.stderr}`,
  )
  return result.stdout
}

/** Initialize an empty repository with local identity configured. */
function initRepo(t, prefix) {
  const root = tmpDir(t, prefix)
  runGit(root, ['init', '-q', '-b', 'main'])
  runGit(root, ['config', 'user.name', 'Path Lease Test'])
  runGit(root, ['config', 'user.email', 'path-lease@example.invalid'])
  return root
}

/** Create a committed repository with a seed file and a base commit. */
function makeRepo(t, prefix) {
  const root = initRepo(t, prefix)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(root, 'src', 'seed.txt'), 'seed\n')
  runGit(root, ['add', '-A'])
  runGit(root, ['commit', '-qm', 'seed'])
  const base = runGit(root, ['rev-parse', 'HEAD']).trim()
  return { root, base }
}

/** Assert that an operation throws a PathLeaseError with code and exit code. */
function assertCode(operation, code, exitCode = 2) {
  assert.throws(operation, (error) => {
    assert.ok(error instanceof PathLeaseError)
    assert.equal(error.code, code)
    assert.equal(error.exitCode, exitCode)
    return true
  })
}

/** Find an executable on PATH and return its absolute path. */
function findExecutable(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(directory, name)
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`cannot find ${name} on PATH`)
}

/** Run an operation while a wrapper git fails commands containing pattern. */
function withGitFailure(t, pattern, operation) {
  const realGit = findExecutable('git')
  const bin = tmpDir(t, 'pl-bin-')
  const wrapper = join(bin, 'git')
  const script = [
    '#!/bin/sh',
    'case "$*" in',
    `  *"${pattern}"*) printf '%s\\n' 'simulated git failure' >&2; exit 1 ;;`,
    'esac',
    `exec "${realGit}" "$@"`,
    '',
  ].join('\n')
  writeFileSync(wrapper, script, { mode: 0o755 })
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${previousPath}`
  try {
    return operation()
  } finally {
    process.env.PATH = previousPath
  }
}


/** Return a sorted display list for parsed request paths. */
function displays(paths) {
  return paths.map((path) => path.display)
}

test('node version guard, text sanitization, and fold rules', () => {
  assertNodeVersion('22.19.0')
  assertNodeVersion('24.0.0')
  assertCode(() => assertNodeVersion('22.18.9'), 'node_version_unsupported')
  assertCode(() => assertNodeVersion('20.11.0'), 'node_version_unsupported')

  assert.equal(
    sanitizeText(' a\u0000b\n\tc '),
    ' a\\u0000b\\u000a\\u0009c ',
  )
  assert.equal(foldPath('CAF\u00c9'), foldPath('cafe\u0301'))
  assert.equal(foldPath('CAF\u00c9'), 'caf\u00e9')
  assert.equal(foldPath('Stra\u00dfe'), 'strasse')
  assert.equal(foldPath('\u017f'), 's')
  assert.equal(FOLD_RULE_VERSION, 1)
  assert.equal(CONFLICT_RULE_VERSION, 1)
  assert.equal(CLOCK_ROLLBACK_TOLERANCE_MS, 60_000)

  const clock = () => new Date(T1)
  assert.equal(nowIso(clock), T1)
  assert.equal(addMinutes(T0, 10), T1)
  assert.throws(() => nowIso(() => new Date('invalid')), /invalid timestamp/u)
})

test('path syntax rejection, parsing, ordering, and duplicate kind checks', (t) => {
  const invalid = [
    '',
    ' a',
    'a ',
    '/abs',
    'C:/abs',
    '..',
    '../a',
    'a/../b',
    './a',
    'a//b',
    'a\\b',
    'a\u0000b',
    '*',
    'a/*',
    'a/**/b',
    '**/a',
    'a?',
    'a[',
  ]
  for (const entry of invalid) {
    assertCode(() => parseRequestPath(entry), 'invalid_path')
  }
  assertCode(() => parseRequestPath(123), 'invalid_path')

  assert.deepEqual(parseRequestPath('src/**'), {
    pathKey: 'src',
    display: 'src/',
    kind: 'dir',
    literalPath: 'src',
  })
  assert.deepEqual(parseRequestPath('src/'), {
    pathKey: 'src',
    display: 'src/',
    kind: 'dir',
    literalPath: 'src',
  })
  assert.deepEqual(parseRequestPath('Cafe\u0301/a.ts'), {
    pathKey: 'caf\u00e9/a.ts',
    display: 'Caf\u00e9/a.ts',
    kind: 'file',
    literalPath: 'Caf\u00e9/a.ts',
  })

  const root = initRepo(t, 'pl-parse-')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'a.ts'), 'a')
  writeFileSync(join(root, 'src', 'b.ts'), 'b')

  assertCode(() => parseRequestPaths(root, []), 'invalid_path')
  assertCode(() => parseRequestPaths(root, 'src/a.ts'), 'invalid_path')
  assert.deepEqual(
    displays(parseRequestPaths(root, ['src/**', 'src/', 'src/b.ts', 'src/a.ts'])),
    ['src/', 'src/a.ts', 'src/b.ts'],
  )
  assert.deepEqual(
    displays(parseRequestPaths(root, ['missing', 'missing'])),
    ['missing'],
  )
  assert.deepEqual(
    displays(parseRequestPaths(root, ['missing/**', 'missing/'])),
    ['missing/'],
  )
  assertCode(
    () => parseRequestPaths(root, ['missing', 'missing/']),
    'invalid_path',
  )
  assert.deepEqual(
    displays(parseRequestPaths(root, ['Cafe\u0301', 'caf\u00e9'])),
    ['caf\u00e9'],
  )
})

test('filesystem kinds, symlink prefixes, conflicts, and change coverage', (t) => {
  const root = initRepo(t, 'pl-paths-')
  mkdirSync(join(root, 'A'))
  mkdirSync(join(root, 'dir'))
  writeFileSync(join(root, 'z'), 'z')
  writeFileSync(join(root, 'dir', 'x'), 'x')
  symlinkSync('dir/x', join(root, 'link'))

  assert.deepEqual(
    displays(parseRequestPaths(root, ['A/**', 'A/'])),
    ['A/'],
  )
  assert.equal(
    parseRequestPaths(root, ['A/'])[0].pathKey,
    parseRequestPaths(root, ['a/'])[0].pathKey,
  )
  assert.equal(parseRequestPaths(root, ['dir/x'])[0].kind, 'file')
  assertCode(() => parseRequestPaths(root, ['dir/x/']), 'path_kind_mismatch')
  assertCode(() => parseRequestPaths(root, ['dir']), 'path_kind_mismatch')
  assertCode(() => parseRequestPaths(root, ['z/']), 'path_kind_mismatch')
  assertCode(() => parseRequestPaths(root, ['link']), 'symlink_in_path')
  assertCode(() => parseRequestPaths(root, ['link/x']), 'symlink_in_path')
  assertCode(() => parseRequestPaths(root, ['link/']), 'symlink_in_path')
  assertCode(() => parseRequestPaths(root, ['z/child']), 'invalid_path')

  assert.equal(segmentPrefixConflict('a', 'a/b'), true)
  assert.equal(segmentPrefixConflict('a/b', 'a'), true)
  assert.equal(segmentPrefixConflict('a', 'a'), true)
  assert.equal(segmentPrefixConflict('src/a', 'src/ab'), false)
  assert.equal(
    pathsConflict(
      [{ pathKey: foldPath('Src/A') }],
      [{ pathKey: foldPath('src/a/b') }],
    ),
    true,
  )
  assert.equal(pathCoveredByLease({ kind: 'file', pathKey: 'a' }, 'a'), true)
  assert.equal(pathCoveredByLease({ kind: 'file', pathKey: 'a' }, 'a/b'), false)
  assert.equal(pathCoveredByLease({ kind: 'dir', pathKey: 'src' }, 'src'), true)
  assert.equal(
    pathCoveredByLease({ kind: 'dir', pathKey: 'src' }, 'src/a'),
    true,
  )
  assert.equal(pathCoveredByLease({ kind: 'dir', pathKey: 'src' }, 'src2/a'), false)

  const fileLease = [{ kind: 'file', pathKey: foldPath('a') }]
  const dirLease = [{ kind: 'dir', pathKey: foldPath('src') }]
  assert.deepEqual(uncoveredChanges(fileLease, ['A']), [])
  assert.deepEqual(uncoveredChanges(fileLease, ['a/b']), ['a/b'])
  assert.deepEqual(uncoveredChanges(dirLease, ['src/a', 'other/b']), ['other/b'])
})

test('real filesystem NFC/NFD names fold to the same key', (t) => {
  const root = tmpDir(t, 'pl-real-')
  const composed = 'Caf\u00e9.txt'
  const decomposed = 'Cafe\u0301.txt'
  writeFileSync(join(root, composed), 'content')
  writeFileSync(join(root, 'A'), 'a')
  const parsedComposed = parseRequestPaths(root, [composed])[0]
  const parsedDecomposed = parseRequestPaths(root, [decomposed])[0]
  assert.equal(parsedComposed.pathKey, parsedDecomposed.pathKey)
  assert.equal(parsedComposed.display, parsedDecomposed.display)
  assert.equal(parseRequestPaths(root, ['A'])[0].pathKey, parseRequestPaths(root, ['a'])[0].pathKey)
})

test('directory checks fail on tracked symlinks, local symlinks, and scan errors', (t) => {
  const localRepo = makeRepo(t, 'pl-local-symlink-')
  mkdirSync(join(localRepo.root, 'src'), { recursive: true })
  symlinkSync('seed.txt', join(localRepo.root, 'src', 'local-link'))
  assertCode(
    () => parseRequestPaths(localRepo.root, ['src/']),
    'symlink_in_directory',
  )

  const tracked = makeRepo(t, 'pl-tracked-symlink-')
  symlinkSync('seed.txt', join(tracked.root, 'src', 'tracked-link'))
  runGit(tracked.root, ['add', '-A'])
  runGit(tracked.root, ['commit', '-qm', 'symlink'])
  assertCode(
    () => parseRequestPaths(tracked.root, ['src/']),
    'symlink_in_directory',
  )

  const colon = makeRepo(t, 'pl-colon-symlink-')
  mkdirSync(join(colon.root, ':colon'))
  symlinkSync('target', join(colon.root, ':colon', 'link'))
  runGit(colon.root, ['add', '-A'])
  runGit(colon.root, ['commit', '-qm', 'colon symlink'])
  rmSync(join(colon.root, ':colon', 'link'))
  assertCode(
    () => parseRequestPaths(colon.root, [':colon/']),
    'symlink_in_directory',
  )

  const nonGit = tmpDir(t, 'pl-nongit-')
  mkdirSync(join(nonGit, 'src'))
  writeFileSync(join(nonGit, 'src', 'a.ts'), 'a')
  assertCode(() => parseRequestPaths(nonGit, ['src/']), 'git_failed')

  const lockedRepo = makeRepo(t, 'pl-locked-')
  mkdirSync(join(lockedRepo.root, 'src', 'locked'), { recursive: true })
  writeFileSync(join(lockedRepo.root, 'src', 'locked', 'a.ts'), 'a')
  const lockedPath = join(lockedRepo.root, 'src', 'locked')
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores directory permission bits')
    return
  }
  chmodSync(lockedPath, 0o000)
  try {
    assertCode(
      () => parseRequestPaths(lockedRepo.root, ['src/']),
      'symlink_scan_failed',
    )
  } finally {
    chmodSync(lockedPath, 0o755)
  }
})

test('git change reads reject failures and symlink findings scan leased dirs', (t) => {
  const { root, base } = makeRepo(t, 'pl-git-')
  assertBaseRef(root, base)
  assertBaseRef(root, 'HEAD')
  assertCode(() => assertBaseRef(root, ''), 'invalid_base')
  assertCode(() => assertBaseRef(root, '-x'), 'invalid_base')
  assertCode(() => assertBaseRef(root, 'bad\u0000ref'), 'invalid_base')
  assertCode(() => assertBaseRef(root, 'refs/heads/missing'), 'invalid_base')

  runGit(root, ['checkout', '-qb', 'feature'])
  writeFileSync(join(root, 'src', 'seed.txt'), 'changed\n')
  writeFileSync(join(root, 'src', 'new.txt'), 'new\n')
  runGit(root, ['add', '-A'])
  runGit(root, ['commit', '-qm', 'feature'])
  const clean = readChangesForCheck(root, base)
  assert.deepEqual(clean.changed, ['src/new.txt', 'src/seed.txt'])
  assert.deepEqual(clean.uncommittedChanges, [])
  assert.ok(clean.treeModes.has('src/seed.txt'))

  symlinkSync('seed.txt', join(root, 'src', 'tracked-link'))
  runGit(root, ['add', '-A'])
  runGit(root, ['commit', '-qm', 'tracked symlink'])
  const withSymlink = readChangesForCheck(root, base)
  assert.ok(withSymlink.changed.includes('src/tracked-link'))
  assert.deepEqual(withSymlink.changedSymlinks, ['src/tracked-link'])
  const leasePaths = [
    { pathKey: foldPath('src'), display: 'src/', kind: 'dir' },
  ]
  assert.deepEqual(checkSymlinkFindings(root, leasePaths, withSymlink), [
    'src/tracked-link',
  ])

  symlinkSync('seed.txt', join(root, 'src', 'local-link'))
  writeFileSync(join(root, 'src', 'seed.txt'), 'dirty\n')
  const dirty = readChangesForCheck(root, base)
  assert.deepEqual(dirty.uncommittedChanges, ['src/seed.txt', 'src/local-link'])
  assert.deepEqual(checkSymlinkFindings(root, leasePaths, dirty), [
    'src/local-link',
    'src/tracked-link',
  ])

  for (const [pattern, code] of [
    ['diff --name-only', 'invalid_base'],
    ['diff --raw', 'git_failed'],
    ['ls-tree', 'git_failed'],
    ['status --porcelain', 'git_failed'],
  ]) {
    withGitFailure(t, pattern, () => {
      assertCode(() => readChangesForCheck(root, base), code)
    })
  }

  const lockedRepo = makeRepo(t, 'pl-check-locked-')
  mkdirSync(join(lockedRepo.root, 'src', 'locked'), { recursive: true })
  writeFileSync(join(lockedRepo.root, 'src', 'locked', 'file.txt'), 'x')
  const lockedPath = join(lockedRepo.root, 'src', 'locked')
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores directory permission bits')
  } else {
    chmodSync(lockedPath, 0o000)
    try {
      const changes = readChangesForCheck(lockedRepo.root, lockedRepo.base)
      assertCode(
        () => checkSymlinkFindings(
          lockedRepo.root,
          [{ pathKey: foldPath('src'), display: 'src/', kind: 'dir' }],
          changes,
        ),
        'symlink_scan_failed',
      )
    } finally {
      chmodSync(lockedPath, 0o755)
    }
  }
})
