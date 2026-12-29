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
  resolveMainCheckoutRoot,
  resolveWorktreeRoot,
  sanitizeText,
  segmentPrefixConflict,
  uncoveredChangeDetails,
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

/** Run git with raw byte input/output for paths that are not valid UTF-8. */
function runGitBytes(cwd, args, input) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    input,
    env: GIT_ENV,
  })
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed: ${result.stderr.toString()}`,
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
  })
  assert.deepEqual(parseRequestPath('src/'), {
    pathKey: 'src',
    display: 'src/',
    kind: 'dir',
  })
  assert.deepEqual(parseRequestPath('Cafe\u0301/a.ts'), {
    pathKey: 'caf\u00e9/a.ts',
    display: 'Caf\u00e9/a.ts',
    kind: 'file',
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
  const fileLease = [
    { pathKey: foldPath('a'), display: 'a', kind: 'file' },
  ]
  const dirLease = [
    { pathKey: foldPath('src'), display: 'src/', kind: 'dir' },
  ]
  assert.equal(pathCoveredByLease(fileLease[0], 'a'), true)
  assert.equal(pathCoveredByLease(fileLease[0], 'a/b'), false)
  assert.equal(pathCoveredByLease(dirLease[0], 'src'), true)
  assert.equal(pathCoveredByLease(dirLease[0], 'src/a'), true)
  assert.equal(pathCoveredByLease(dirLease[0], 'src2/a'), false)
  assert.deepEqual(uncoveredChanges(fileLease, ['A']), ['A'])
  assert.deepEqual(uncoveredChanges(fileLease, ['a/b']), ['a/b'])
  assert.deepEqual(uncoveredChanges(dirLease, ['src/a', 'other/b']), ['other/b'])

  const readmeLease = [
    { pathKey: foldPath('README.md'), display: 'README.md', kind: 'file' },
  ]
  assert.equal(pathCoveredByLease(readmeLease[0], 'README.md'), true)
  assert.equal(pathCoveredByLease(readmeLease[0], 'readme.md'), false)
  assert.deepEqual(uncoveredChangeDetails(readmeLease, ['readme.md']), [
    { path: 'readme.md', reason: 'spelling_mismatch' },
  ])
  const upperDirLease = [
    { pathKey: foldPath('Src'), display: 'Src/', kind: 'dir' },
  ]
  assert.equal(pathCoveredByLease(upperDirLease[0], 'Src/a.ts'), true)
  assert.equal(pathCoveredByLease(upperDirLease[0], 'src/a.ts'), false)
  assert.deepEqual(uncoveredChangeDetails(upperDirLease, ['src/a.ts']), [
    { path: 'src/a.ts', reason: 'spelling_mismatch' },
  ])

  const dotlessLease = [
    { pathKey: foldPath('\u0131'), display: '\u0131', kind: 'file' },
  ]
  assert.equal(pathCoveredByLease(dotlessLease[0], '\u0131'), true)
  assert.equal(pathCoveredByLease(dotlessLease[0], 'i'), false)
  assert.deepEqual(uncoveredChanges(dotlessLease, ['\u0131', 'i', 'I']), [
    'i',
    'I',
  ])
  assert.deepEqual(uncoveredChangeDetails(dotlessLease, ['i', 'I']), [
    { path: 'i', reason: 'spelling_mismatch' },
    { path: 'I', reason: 'spelling_mismatch' },
  ])
  const nfdLease = [
    {
      pathKey: foldPath('Caf\u00e9'),
      display: 'Cafe\u0301/',
      kind: 'dir',
    },
  ]
  assert.deepEqual(
    uncoveredChanges(nfdLease, ['Caf\u00e9/a', 'Cafe\u0301/a', 'caf\u00e9/a']),
    ['caf\u00e9/a'],
  )
  assert.deepEqual(uncoveredChangeDetails(nfdLease, ['caf\u00e9/a']), [
    { path: 'caf\u00e9/a', reason: 'spelling_mismatch' },
  ])
  for (const badLease of [
    null,
    { kind: 'file', pathKey: 'a' },
    { kind: 'file', pathKey: 'a', display: 1 },
    { kind: 'other', pathKey: 'a', display: 'a' },
    { kind: 'file', pathKey: 'a', display: '/' },
    { kind: 'file', display: 'a' },
  ]) {
    assertCode(() => pathCoveredByLease(badLease, 'a'), 'invalid_path')
  }
})

test('directory index symlinks are found across case and NFD spellings', (t) => {
  const caseRepo = makeRepo(t, 'pl-index-case-')
  symlinkSync('seed.txt', join(caseRepo.root, 'src', 'index-link'))
  runGit(caseRepo.root, ['add', '-A'])
  runGit(caseRepo.root, ['commit', '-qm', 'index symlink'])
  rmSync(join(caseRepo.root, 'src', 'index-link'))
  assertCode(
    () => parseRequestPaths(caseRepo.root, ['SRC/']),
    'symlink_in_directory',
  )

  const nfdRepo = initRepo(t, 'pl-index-nfd-')
  runGit(nfdRepo, ['config', 'core.precomposeunicode', 'false'])
  const nfdDir = 'Cafe\u0301'
  mkdirSync(join(nfdRepo, nfdDir))
  writeFileSync(join(nfdRepo, nfdDir, 'seed.txt'), 'seed')
  symlinkSync('seed.txt', join(nfdRepo, nfdDir, 'link'))
  runGit(nfdRepo, ['add', '-A'])
  runGit(nfdRepo, ['commit', '-qm', 'nfd index symlink'])
  rmSync(join(nfdRepo, nfdDir, 'link'))
  assertCode(
    () => parseRequestPaths(nfdRepo, ['Caf\u00e9/']),
    'symlink_in_directory',
  )
})

test('check reports a leased path or ancestor that became a symlink', (t) => {
  const { root, base } = makeRepo(t, 'pl-lease-symlink-')
  runGit(root, ['checkout', '-qb', 'feature'])
  writeFileSync(join(root, 'other.txt'), 'x')
  runGit(root, ['add', 'other.txt'])
  runGit(root, ['commit', '-qm', 'other'])
  mkdirSync(join(root, 'leased'))
  writeFileSync(join(root, 'leased', 'a.txt'), 'a')
  rmSync(join(root, 'leased'), { recursive: true })
  symlinkSync('src', join(root, 'leased'))
  symlinkSync('seed.txt', join(root, 'linked-file'))
  const changes = readChangesForCheck(root, base)
  const dirLease = [
    {
      pathKey: foldPath('leased'),
      display: 'leased/',
      kind: 'dir',
    },
  ]
  assert.ok(checkSymlinkFindings(root, dirLease, changes).includes('leased'))
  const fileLease = [
    {
      pathKey: foldPath('leased/a.txt'),
      display: 'leased/a.txt',
      kind: 'file',
    },
  ]
  assert.ok(checkSymlinkFindings(root, fileLease, changes).includes('leased'))
  const selfLease = [
    {
      pathKey: foldPath('linked-file'),
      display: 'linked-file',
      kind: 'file',
    },
  ]
  assert.ok(
    checkSymlinkFindings(root, selfLease, changes).includes('linked-file'),
  )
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

test('NFD symlink prefixes are rejected before and after a lease is recorded', (t) => {
  const { root, base } = makeRepo(t, 'pl-nfd-prefix-')
  const nfd = 'Cafe\u0301'
  const nfc = nfd.normalize('NFC')
  const lease = parseRequestPaths(root, [`${nfd}/file`])
  symlinkSync('src', join(root, nfd))
  const requests = [`${nfd}/file`, `${nfd}/dir/`]
  for (const path of requests) {
    assertCode(() => parseRequestPaths(root, [path]), 'symlink_in_path')
  }
  if (!existsSync(join(root, nfc))) {
    mkdirSync(join(root, nfc))
    assertCode(() => parseRequestPaths(root, [requests[0]]), 'symlink_in_path')
  }
  const findings = checkSymlinkFindings(root, lease, readChangesForCheck(root, base))
  assert.ok(findings.some((path) => path.normalize('NFC') === nfc))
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

test('check finds HEAD-only symlinks under case and NFD directory spellings', (t) => {
  const caseRepo = initRepo(t, 'pl-head-case-')
  mkdirSync(join(caseRepo, 'SRC'))
  writeFileSync(join(caseRepo, 'SRC', 'seed.txt'), 'seed')
  symlinkSync('seed.txt', join(caseRepo, 'SRC', 'head-link'))
  runGit(caseRepo, ['add', '-A'])
  runGit(caseRepo, ['commit', '-qm', 'base with symlink'])
  const caseBase = runGit(caseRepo, ['rev-parse', 'HEAD']).trim()
  runGit(caseRepo, ['checkout', '-qb', 'feature'])
  writeFileSync(join(caseRepo, 'other.txt'), 'x')
  runGit(caseRepo, ['add', 'other.txt'])
  runGit(caseRepo, ['commit', '-qm', 'other'])
  rmSync(join(caseRepo, 'SRC', 'head-link'))
  const caseChanges = readChangesForCheck(caseRepo, caseBase)
  assert.deepEqual(caseChanges.changed, ['other.txt'])
  assert.equal(caseChanges.changedSymlinks.length, 0)
  assert.equal(existsSync(join(caseRepo, 'SRC', 'head-link')), false)
  const caseLease = [
    {
      pathKey: foldPath('src'),
      display: 'src/',
      kind: 'dir',
    },
  ]
  assert.ok(
    checkSymlinkFindings(caseRepo, caseLease, caseChanges).includes(
      'SRC/head-link',
    ),
  )

  const nfdRepo = initRepo(t, 'pl-head-nfd-')
  runGit(nfdRepo, ['config', 'core.precomposeunicode', 'false'])
  const nfdDir = 'Cafe\u0301'
  mkdirSync(join(nfdRepo, nfdDir))
  writeFileSync(join(nfdRepo, nfdDir, 'seed.txt'), 'seed')
  symlinkSync('seed.txt', join(nfdRepo, nfdDir, 'head-link'))
  runGit(nfdRepo, ['add', '-A'])
  runGit(nfdRepo, ['commit', '-qm', 'base nfd with symlink'])
  const nfdBase = runGit(nfdRepo, ['rev-parse', 'HEAD']).trim()
  runGit(nfdRepo, ['checkout', '-qb', 'feature'])
  writeFileSync(join(nfdRepo, 'other.txt'), 'x')
  runGit(nfdRepo, ['add', 'other.txt'])
  runGit(nfdRepo, ['commit', '-qm', 'other'])
  rmSync(join(nfdRepo, nfdDir, 'head-link'))
  const nfdChanges = readChangesForCheck(nfdRepo, nfdBase)
  assert.deepEqual(nfdChanges.changed, ['other.txt'])
  const nfdLease = [
    {
      pathKey: foldPath('Caf\u00e9'),
      display: 'Caf\u00e9/',
      kind: 'dir',
    },
  ]
  const nfdFindings = checkSymlinkFindings(nfdRepo, nfdLease, nfdChanges)
  assert.ok(
    nfdFindings.some(
      (path) =>
        path.normalize('NFC').startsWith('Caf\u00e9/') &&
        path.endsWith('head-link'),
    ),
  )
})

test('git path decoding keeps a leading U+FEFF in committed file names', (t) => {
  const { root, base } = makeRepo(t, 'pl-bom-')
  const bomPath = '\uFEFFx'
  writeFileSync(join(root, bomPath), 'bom\n')
  runGit(root, ['add', '--', bomPath])
  runGit(root, ['commit', '-qm', 'bom file'])
  const changes = readChangesForCheck(root, base)
  assert.deepEqual(changes.changed, [bomPath])
  const xPaths = parseRequestPaths(root, ['x'])
  assert.equal(pathCoveredByLease(xPaths[0], bomPath), false)
  assert.deepEqual(uncoveredChanges(xPaths, changes.changed), [bomPath])
  assertCode(() => parseRequestPaths(root, [bomPath]), 'invalid_path')
})

test('git path reads reject invalid UTF-8 bytes', (t) => {
  const { root, base } = makeRepo(t, 'pl-invalid-utf8-')
  const blob = runGit(root, ['hash-object', '-w', 'src/seed.txt']).trim()
  const entry = Buffer.concat([
    Buffer.from(`100644 ${blob}\tbad`),
    Buffer.from([0xff]),
    Buffer.from([0]),
  ])
  runGitBytes(root, ['update-index', '-z', '--index-info'], entry)
  assertCode(() => parseRequestPaths(root, ['src/']), 'invalid_path_encoding')
  assertCode(() => readChangesForCheck(root, base), 'invalid_path_encoding')
})

test('main checkout and worktree roots resolve from nested directories', (t) => {
  const { root } = makeRepo(t, 'pl-roots-')
  assert.equal(resolveMainCheckoutRoot(join(root, 'src')), realpathSync(root))
  assert.equal(resolveWorktreeRoot(join(root, 'src')), realpathSync(root))
  const wt = join(tmpDir(t, 'pl-worktree-'), 'work')
  runGit(root, ['worktree', 'add', '-q', '-b', 'wt-branch', wt])
  assert.equal(resolveWorktreeRoot(join(wt, 'src')), realpathSync(wt))
  assert.equal(
    resolveMainCheckoutRoot(join(wt, 'src')),
    realpathSync(root),
  )
  const bare = tmpDir(t, 'pl-bare-')
  runGit(bare, ['init', '--bare', '-q'])
  assertCode(() => resolveMainCheckoutRoot(bare), 'repo_root_unresolved')
  const plain = tmpDir(t, 'pl-plain-')
  assertCode(() => resolveWorktreeRoot(plain), 'repo_root_unresolved')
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
