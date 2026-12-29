import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  LOCAL_DSH_VARIABLE,
  LOCAL_REPOSITORY_VARIABLE,
  REPOSITORY_DSH_VARIABLE,
  REPOSITORY_REPOSITORY_VARIABLE,
  resolveDshBinary,
  resolveLocalRepository,
  resolveRunnerPath,
  validateRunnerPathVariable,
} from '../../scripts/lib/runner-paths.mjs'
import { collectHeavyEnvironment, environmentInputs } from '../../scripts/lib/heavy-environment.mjs'
import { binaryForHostRole } from '../../scripts/lib/dsh-host-session.mjs'
import { prepareRunner } from '../../scripts/ci/heavy-prepare.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function withTemp(operation) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-runner-paths-'))
  try {
    return operation(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function executable(path) {
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, 0o755)
  return path
}

test('runner path validation and source precedence are exact', () => {
  assert.equal(validateRunnerPathVariable('/Users/alice/my repo', 'X'), '/Users/alice/my repo')
  assert.throws(() => validateRunnerPathVariable('-repo', 'DSH_REPO'), /DSH_REPO must not start with '-'/u)
  assert.throws(() => validateRunnerPathVariable('/a\nb', 'DSH_REPO'), /DSH_REPO must not contain control characters/u)
  assert.throws(() => validateRunnerPathVariable('dsh', 'DSH_BIN_PATH'), /DSH_BIN_PATH must be an absolute path/u)
  assert.throws(() => validateRunnerPathVariable('relative/repo', 'DSH_REPO'), /DSH_REPO must be an absolute path/u)
  assert.throws(
    () => validateRunnerPathVariable('/Users/alice/bin/dsh ', 'DSH_BIN_PATH'),
    /DSH_BIN_PATH must not have leading or trailing whitespace/u,
  )
  assert.throws(
    () => validateRunnerPathVariable(' /Users/alice/bin/dsh', LOCAL_DSH_VARIABLE),
    /DSH_COWORK_LOCAL_DSH_BIN_PATH must not have leading or trailing whitespace/u,
  )
  assert.throws(
    () => validateRunnerPathVariable('/Users/alice/repo ', LOCAL_REPOSITORY_VARIABLE),
    /DSH_COWORK_LOCAL_REPO_PATH must not have leading or trailing whitespace/u,
  )
  assert.throws(
    () => validateRunnerPathVariable('/Users/alice/repo ', REPOSITORY_REPOSITORY_VARIABLE),
    /HEAVY_REPO_PATH must not have leading or trailing whitespace/u,
  )
  const input = { localVariable: LOCAL_REPOSITORY_VARIABLE, repositoryVariable: REPOSITORY_REPOSITORY_VARIABLE, role: 'test' }
  const cases = [
    {
      name: 'local wins over repository variable',
      environment: { [LOCAL_REPOSITORY_VARIABLE]: '/Users/alice/local repo', [REPOSITORY_REPOSITORY_VARIABLE]: '/repo' },
      expected: { value: '/Users/alice/local repo', variable: LOCAL_REPOSITORY_VARIABLE, source: `runner .env variable ${LOCAL_REPOSITORY_VARIABLE}` },
    },
    {
      name: 'empty local falls back to repository variable',
      environment: { [LOCAL_REPOSITORY_VARIABLE]: '', [REPOSITORY_REPOSITORY_VARIABLE]: '/repo with space' },
      expected: { value: '/repo with space', variable: REPOSITORY_REPOSITORY_VARIABLE, source: `repository variable ${REPOSITORY_REPOSITORY_VARIABLE}` },
    },
    {
      name: 'unset local falls back to repository variable',
      environment: { [REPOSITORY_REPOSITORY_VARIABLE]: '/repo' },
      expected: { value: '/repo', variable: REPOSITORY_REPOSITORY_VARIABLE, source: `repository variable ${REPOSITORY_REPOSITORY_VARIABLE}` },
    },
    {
      name: 'neither variable is set',
      environment: {},
      error: /repository variable HEAVY_REPO_PATH is not set and runner \.env variable DSH_COWORK_LOCAL_REPO_PATH is not set/u,
    },
    {
      name: 'set local with leading dash fails without falling back',
      environment: { [LOCAL_REPOSITORY_VARIABLE]: '-bad', [REPOSITORY_REPOSITORY_VARIABLE]: '/repo' },
      error: /DSH_COWORK_LOCAL_REPO_PATH must not start with '-'/u,
    },
    {
      name: 'set local with newline fails without falling back',
      environment: { [LOCAL_REPOSITORY_VARIABLE]: '/a\nb', [REPOSITORY_REPOSITORY_VARIABLE]: '/repo' },
      error: /DSH_COWORK_LOCAL_REPO_PATH must not contain control characters/u,
    },
    {
      name: 'set repository with leading dash fails',
      environment: { [REPOSITORY_REPOSITORY_VARIABLE]: '--repo' },
      error: /HEAVY_REPO_PATH must not start with '-'/u,
    },
  ]
  for (const entry of cases) {
    if (entry.error) {
      assert.throws(() => resolveRunnerPath({ ...input, environment: entry.environment }), entry.error, entry.name)
    } else {
      assert.deepEqual(resolveRunnerPath({ ...input, environment: entry.environment }), entry.expected, entry.name)
    }
  }
})

test('repository and dsh resolution check the local path and never fall back after a bad local value', () => {
  withTemp((directory) => {
    const repo = join(directory, 'repo with space')
    mkdirSync(join(repo, '.git'), { recursive: true })
    const dsh = executable(join(directory, 'dsh binary'))
    const fallbackRepo = join(directory, 'fallback-repo')
    mkdirSync(join(fallbackRepo, '.git'), { recursive: true })
    const fallbackDsh = executable(join(directory, 'fallback-dsh'))

    assert.equal(resolveLocalRepository({
      environment: { [LOCAL_REPOSITORY_VARIABLE]: repo, [REPOSITORY_REPOSITORY_VARIABLE]: '/absent' },
    }).value, repo)
    assert.equal(resolveLocalRepository({
      environment: { [REPOSITORY_REPOSITORY_VARIABLE]: fallbackRepo },
    }).source, `repository variable ${REPOSITORY_REPOSITORY_VARIABLE}`)
    assert.throws(
      () => resolveLocalRepository({
        environment: { [LOCAL_REPOSITORY_VARIABLE]: join(directory, 'missing'), [REPOSITORY_REPOSITORY_VARIABLE]: fallbackRepo },
      }),
      new RegExp(`${LOCAL_REPOSITORY_VARIABLE} is not a local repository`, 'u'),
    )
    assert.throws(
      () => resolveLocalRepository({
        environment: { [LOCAL_REPOSITORY_VARIABLE]: '-bad', [REPOSITORY_REPOSITORY_VARIABLE]: fallbackRepo },
      }),
      /DSH_COWORK_LOCAL_REPO_PATH must not start with '-'/u,
    )
    assert.equal(resolveDshBinary({
      environment: { [LOCAL_DSH_VARIABLE]: dsh, [REPOSITORY_DSH_VARIABLE]: '/absent' },
    }).value, dsh)
    assert.equal(resolveDshBinary({
      environment: { [REPOSITORY_DSH_VARIABLE]: fallbackDsh },
    }).source, `repository variable ${REPOSITORY_DSH_VARIABLE}`)
    const plain = join(directory, 'not executable dsh')
    writeFileSync(plain, 'plain')
    assert.throws(
      () => resolveDshBinary({
        environment: { [LOCAL_DSH_VARIABLE]: plain, [REPOSITORY_DSH_VARIABLE]: fallbackDsh },
      }),
      new RegExp(`${LOCAL_DSH_VARIABLE} is not executable`, 'u'),
    )
    assert.throws(
      () => resolveDshBinary({ environment: { [LOCAL_DSH_VARIABLE]: '/a\nb' } }),
      /must not contain control characters/u,
    )
    assert.throws(
      () => resolveLocalRepository({
        environment: { [LOCAL_REPOSITORY_VARIABLE]: 'relative-repo', [REPOSITORY_REPOSITORY_VARIABLE]: fallbackRepo },
        isDirectory: () => true,
      }),
      /DSH_COWORK_LOCAL_REPO_PATH must be an absolute path/u,
    )
    assert.throws(
      () => resolveLocalRepository({
        environment: { [LOCAL_REPOSITORY_VARIABLE]: `${repo} `, [REPOSITORY_REPOSITORY_VARIABLE]: fallbackRepo },
      }),
      /DSH_COWORK_LOCAL_REPO_PATH must not have leading or trailing whitespace/u,
    )
    assert.throws(
      () => resolveLocalRepository({
        environment: { [REPOSITORY_REPOSITORY_VARIABLE]: `${fallbackRepo} ` },
      }),
      /HEAVY_REPO_PATH must not have leading or trailing whitespace/u,
    )
    assert.throws(
      () => resolveDshBinary({ environment: { [REPOSITORY_DSH_VARIABLE]: 'dsh' } }),
      /DSH_BIN_PATH must be an absolute path/u,
    )
    const dshDirectory = join(directory, 'dsh-directory')
    mkdirSync(dshDirectory)
    assert.throws(
      () => resolveDshBinary({ environment: { [LOCAL_DSH_VARIABLE]: dshDirectory } }),
      new RegExp(`${LOCAL_DSH_VARIABLE} is not executable.*not a regular file`, 'u'),
    )
    const link = join(directory, 'dsh-link')
    const target = executable(join(directory, 'dsh-target'))
    symlinkSync(target, link)
    assert.equal(resolveDshBinary({ environment: { [LOCAL_DSH_VARIABLE]: link } }).value, link)
    const linkDirectory = join(directory, 'dsh-link-directory')
    symlinkSync(dshDirectory, linkDirectory)
    assert.throws(
      () => resolveDshBinary({ environment: { [LOCAL_DSH_VARIABLE]: linkDirectory } }),
      /DSH_COWORK_LOCAL_DSH_BIN_PATH is not executable.*not a regular file/u,
    )
  })
})

test('validated dsh path is used by both the summary and the latest host matrix', () => {
  withTemp((directory) => {
    const valid = executable(join(directory, 'dsh'))
    writeFileSync(valid, '#!/bin/sh\necho 0.8.0\n')
    const padded = executable(`${valid} `)
    writeFileSync(padded, '#!/bin/sh\necho 0.9.0\n')
    const cases = [
      { name: 'local dsh variable', variable: LOCAL_DSH_VARIABLE },
      { name: 'repository dsh variable', variable: REPOSITORY_DSH_VARIABLE },
    ]
    for (const entry of cases) {
      const environmentFor = (path) => ({ [entry.variable]: path })
      for (const [label, value] of [['trailing whitespace', `${valid} `], ['leading whitespace', ` ${valid}`]]) {
        assert.throws(
          () => resolveDshBinary({ environment: environmentFor(value) }),
          new RegExp(`${entry.variable} must not have leading or trailing whitespace`, 'u'),
          `${entry.name} ${label}`,
        )
      }
      const environment = {
        RUNNER_NAME: 'mac-mini',
        LOCAL_REPO: '/Users/alice/my repo',
        LOCAL_REPO_SOURCE: `runner .env variable ${LOCAL_REPOSITORY_VARIABLE}`,
        DSH_BIN_LATEST: valid,
        ...environmentFor(valid),
      }
      const resolved = resolveDshBinary({ environment })
      assert.equal(resolved.value, valid, `${entry.name}: validated binary`)
      assert.equal(binaryForHostRole('latest', environment), resolved.value, `${entry.name}: host matrix binary`)
      const summary = collectHeavyEnvironment({
        environment,
        workspace: '/workspace',
        nodeVersion: 'v22.21.1',
        readPlaywright: () => '1.58.2',
        readVisual: () => '2 files; sha256 abcdef',
      })
      assert.equal(summary.dsh.value, '0.8.0', `${entry.name}: summary executes the validated binary`)
    }
  })
})

test('heavy environment reports repository provenance and resolves the local dsh binary', () => {
  withTemp((directory) => {
    const dsh = join(directory, 'dsh')
    writeFileSync(dsh, '#!/bin/sh\necho 0.8.0\n')
    chmodSync(dsh, 0o755)
    const environment = collectHeavyEnvironment({
      environment: {
        RUNNER_NAME: 'mac-mini',
        [LOCAL_DSH_VARIABLE]: dsh,
        LOCAL_REPO: '/Users/alice/my repo',
        LOCAL_REPO_SOURCE: `runner .env variable ${LOCAL_REPOSITORY_VARIABLE}`,
      },
      workspace: '/workspace',
      nodeVersion: 'v22.21.1',
      readPlaywright: () => '1.57.0',
      readVisual: () => '2 files; sha256 abcdef',
    })
    assert.deepEqual(environment.dsh, { value: '0.8.0', reason: null })
    assert.deepEqual(environment.repository, {
      value: `/Users/alice/my repo（来源：runner .env variable ${LOCAL_REPOSITORY_VARIABLE}）`,
      reason: null,
    })
    assert.match(environmentInputs(environment).find((row) => row.label === 'repository').value, /\/Users\/alice/u)
    const fallback = collectHeavyEnvironment({
      environment: {
        RUNNER_NAME: 'macbook',
        [REPOSITORY_DSH_VARIABLE]: dsh,
        LOCAL_REPO: '/Users/alice/repo',
        LOCAL_REPO_SOURCE: `repository variable ${REPOSITORY_REPOSITORY_VARIABLE}`,
      },
      workspace: '/workspace',
      nodeVersion: 'v22.21.1',
      readPlaywright: () => '1.57.0',
      readVisual: () => '2 files; sha256 abcdef',
    })
    assert.equal(fallback.dsh.value, '0.8.0')
    assert.match(fallback.repository.value, /repository variable HEAVY_REPO_PATH/u)
    const trailing = `${dsh} `
    writeFileSync(trailing, '#!/bin/sh\necho 0.9.0\n')
    chmodSync(trailing, 0o755)
    const trailingEnvironment = collectHeavyEnvironment({
      environment: {
        RUNNER_NAME: 'macbook',
        [LOCAL_DSH_VARIABLE]: trailing,
        LOCAL_REPO: '/Users/alice/repo',
        LOCAL_REPO_SOURCE: `repository variable ${REPOSITORY_REPOSITORY_VARIABLE}`,
      },
      workspace: '/workspace',
      nodeVersion: 'v22.21.1',
      readPlaywright: () => '1.57.0',
      readVisual: () => '2 files; sha256 abcdef',
    })
    assert.deepEqual(trailingEnvironment.dsh, {
      value: null,
      reason: 'DSH_COWORK_LOCAL_DSH_BIN_PATH must not have leading or trailing whitespace',
    })
    const missing = collectHeavyEnvironment({
      environment: { RUNNER_NAME: 'mac-mini' },
      workspace: '/workspace',
      nodeVersion: 'v22.21.1',
      readPlaywright: () => '1.57.0',
      readVisual: () => '2 files; sha256 abcdef',
    })
    const rows = environmentInputs(missing)
    assert.equal(rows.length, 6)
    assert.match(missing.repository.reason, /LOCAL_REPO is not set.*DSH_COWORK_LOCAL_REPO_PATH.*HEAVY_REPO_PATH/u)
    assert.match(missing.dsh.reason, /DSH_BIN_PATH.*DSH_COWORK_LOCAL_DSH_BIN_PATH/u)
    assert.match(rows.find((row) => row.label === 'repository').value, /^未知（LOCAL_REPO is not set/u)
    assert.match(rows.find((row) => row.label === 'DSH').value, /^未知（/u)
  })
})

test('prepareRunner exports the resolved dsh binary and source to GITHUB_ENV', () => {
  withTemp((directory) => {
    const workspace = join(directory, 'workspace')
    const home = join(directory, 'home')
    mkdirSync(workspace)
    mkdirSync(home)
    writeFileSync(join(workspace, '.node-version'), `${process.version.slice(1)}\n`)
    const githubEnv = join(directory, 'github-env')
    const commandsFile = join(directory, 'commands.jsonl')
    writeFileSync(githubEnv, '')
    writeFileSync(commandsFile, '')
    const dsh = executable(join(directory, 'local dsh'))
    const env = {
      ...process.env,
      HOME: home,
      GITHUB_ENV: githubEnv,
      HEAVY_COMMANDS_FILE: commandsFile,
      [LOCAL_DSH_VARIABLE]: dsh,
      DSH_BIN_PATH: '/absent/repository-dsh',
    }
    const prepared = prepareRunner({ cwd: workspace, env, nodeVersion: process.version })
    assert.equal(prepared.dsh.value, dsh)
    const lines = readFileSync(githubEnv, 'utf8')
    assert.match(lines, new RegExp(`^DSH_BIN_PATH=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(lines, new RegExp(`^DSH_BIN_LATEST=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(lines, new RegExp(`^DSH_BIN=${dsh.replaceAll('/', '\\/')}$`, 'm'))
    assert.match(readFileSync(commandsFile, 'utf8'), /^$/u)
    assert.throws(
      () => prepareRunner({
        cwd: workspace,
        env: { ...env, [LOCAL_DSH_VARIABLE]: '/absent/local-dsh', GITHUB_ENV: join(directory, 'other-env') },
        nodeVersion: process.version,
      }),
      /DSH_COWORK_LOCAL_DSH_BIN_PATH is not executable/u,
    )
  })
})

function checkoutBootstrap(file) {
  let source = readFileSync(resolve(root, '.github/workflows', file), 'utf8')
  if (file === 'ci.yml') {
    const heavyAt = source.indexOf('\n  heavy:\n')
    assert.ok(heavyAt > 0, 'ci.yml has no heavy job')
    source = source.slice(heavyAt)
  }
  const stepName = file === 'ci.yml' ? 'Checkout merge commit' : 'Checkout main'
  const nameAt = source.indexOf(`      - name: ${stepName}\n`)
  assert.notEqual(nameAt, -1, `${file} has no ${stepName} step`)
  const runAt = source.indexOf('        run: |\n', nameAt)
  assert.notEqual(runAt, -1, `${file} checkout has no literal run block`)
  const lines = source.slice(runAt + '        run: |\n'.length).split('\n')
  const body = []
  for (const line of lines) {
    if (line.startsWith('          ')) body.push(line.slice(10))
    else if (line.trim() === '') continue
    else break
  }
  const stopAt = body.findIndex((line) => line.includes('find "$GITHUB_WORKSPACE"'))
  assert.ok(stopAt > 0, `${file} checkout must validate before cleaning the workspace`)
  const snippet = body.slice(0, stopAt).join('\n')
  assert.match(snippet, />> "\$GITHUB_ENV"/u, `${file} checkout must export the resolved path source`)
  return snippet
}

function workflowCloneLine(file) {
  const source = readFileSync(resolve(root, '.github/workflows', file), 'utf8')
  const lines = source.split('\n').filter((line) => line.includes('git clone ') && line.includes('"$LOCAL_REPO"')).map((line) => line.trim())
  assert.equal(lines.length, 1, `${file} must have exactly one local clone line`)
  return lines[0]
}

function git(args, cwd, allowFailure = false) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  if (!allowFailure && result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result
}

test('both heavy checkouts clone with --no-local while the source repository is fetched and garbage-collected', () => {
  for (const file of ['ci.yml', 'heavy-nightly.yml']) {
    const cloneLine = workflowCloneLine(file)
    assert.equal(cloneLine, 'git clone --no-local --no-checkout "$LOCAL_REPO" .', `${file} must use --no-local without --no-hardlinks`)
    withTemp((directory) => {
      const origin = join(directory, 'origin.git')
      git(['init', '--bare', '--initial-branch=main', origin], directory)
      const seed = join(directory, 'seed')
      git(['init', '--initial-branch=main', seed], directory)
      git(['config', 'user.name', 'Test'], seed)
      git(['config', 'user.email', 'test@example.invalid'], seed)
      writeFileSync(join(seed, 'file.txt'), 'seed\n')
      git(['add', 'file.txt'], seed)
      git(['commit', '-m', 'seed'], seed)
      git(['remote', 'add', 'origin', origin], seed)
      git(['push', 'origin', 'main'], seed)
      const source = join(directory, 'source')
      git(['clone', '--no-local', origin, source], directory)
      for (let index = 0; index < 20; index += 1) {
        writeFileSync(join(seed, 'file.txt'), `commit ${index}\n`)
        git(['add', 'file.txt'], seed)
        git(['commit', '-m', `commit ${index}`], seed)
        git(['push', 'origin', 'main'], seed)
      }
      const target = join(directory, 'target')
      mkdirSync(target)
      const roundsFile = join(directory, 'rounds')
      const wrapper = `
        i=0
        (
          child=''
          stop() {
            if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
            exit 0
          }
          trap stop TERM INT
          while true; do
            i=$((i+1))
            printf '%s\\n' "$i" > "$CLONE_ROUNDS_FILE"
            git -C "$LOCAL_REPO" fetch --prune origin >/dev/null 2>&1 &
            child=$!
            wait "$child" || true
            git -C "$LOCAL_REPO" gc --prune=now --quiet >/dev/null 2>&1 &
            child=$!
            wait "$child" || true
          done
        ) &
        bg=$!
        ${cloneLine}
        status=$?
        kill "$bg" 2>/dev/null || true
        wait "$bg" 2>/dev/null || true
        exit "$status"
      `
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', wrapper], {
        cwd: target,
        encoding: 'utf8',
        env: { ...process.env, LOCAL_REPO: source, CLONE_ROUNDS_FILE: roundsFile },
        timeout: 30_000,
      })
      assert.equal(result.status, 0, `${file} clone failed while source changed: ${result.stderr}`)
      assert.ok(Number(readFileSync(roundsFile, 'utf8').trim()) >= 1, `${file} must run fetch and gc during the clone`)
      assert.ok(existsSync(join(target, '.git')), `${file} clone must create a repository`)
    })
  }
})

test('both heavy checkouts validate repository path sources in shell with spaces and bad values', () => {
  for (const file of ['ci.yml', 'heavy-nightly.yml']) {
    const snippet = checkoutBootstrap(file)
    withTemp((directory) => {
      const repo = join(directory, 'repo with space')
      mkdirSync(join(repo, '.git'), { recursive: true })
      const paddedRepo = `${repo} `
      mkdirSync(join(paddedRepo, '.git'), { recursive: true })
      const fallback = join(directory, 'fallback repo')
      mkdirSync(join(fallback, '.git'), { recursive: true })
      let envCounter = 0
      const run = (extra = {}) => {
        envCounter += 1
        const githubEnv = join(directory, `env-${envCounter}`)
        writeFileSync(githubEnv, '')
        const result = spawnSync('bash', ['-euo', 'pipefail', '-c', snippet], {
          env: {
            ...process.env,
            GITHUB_ENV: githubEnv,
            [LOCAL_REPOSITORY_VARIABLE]: '',
            [REPOSITORY_REPOSITORY_VARIABLE]: '',
            LOCAL_REPO: extra[REPOSITORY_REPOSITORY_VARIABLE] ?? '',
            ...extra,
          },
          encoding: 'utf8',
        })
        return { result, githubEnv }
      }
      const local = run({ [LOCAL_REPOSITORY_VARIABLE]: repo, [REPOSITORY_REPOSITORY_VARIABLE]: fallback })
      assert.equal(local.result.status, 0, `${file}: ${local.result.stderr}`)
      assert.equal(
        readFileSync(local.githubEnv, 'utf8'),
        `LOCAL_REPO=${repo}\nLOCAL_REPO_SOURCE=runner .env variable ${LOCAL_REPOSITORY_VARIABLE}\n`,
      )
      const repoSource = run({ [REPOSITORY_REPOSITORY_VARIABLE]: fallback })
      assert.equal(repoSource.result.status, 0, `${file}: ${repoSource.result.stderr}`)
      assert.equal(
        readFileSync(repoSource.githubEnv, 'utf8'),
        `LOCAL_REPO=${fallback}\nLOCAL_REPO_SOURCE=repository variable ${REPOSITORY_REPOSITORY_VARIABLE}\n`,
      )
      const emptyLocal = run({ [LOCAL_REPOSITORY_VARIABLE]: '', [REPOSITORY_REPOSITORY_VARIABLE]: fallback })
      assert.equal(emptyLocal.result.status, 0, `${file}: ${emptyLocal.result.stderr}`)
      const cases = [
        { name: 'none set', expected: /HEAVY_REPO_PATH.*DSH_COWORK_LOCAL_REPO_PATH/u },
        {
          name: 'local missing path',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: join(directory, 'absent'), [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /local repository not found at .*DSH_COWORK_LOCAL_REPO_PATH/u,
        },
        {
          name: 'local leading dash',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: '-bad', [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /DSH_COWORK_LOCAL_REPO_PATH must not start with '-'/u,
        },
        {
          name: 'local relative path',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: 'relative-repo', [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /DSH_COWORK_LOCAL_REPO_PATH must be an absolute path/u,
        },
        {
          name: 'repository relative path',
          extra: { [REPOSITORY_REPOSITORY_VARIABLE]: 'relative-repo' },
          expected: /HEAVY_REPO_PATH must be an absolute path/u,
        },
        {
          name: 'local leading whitespace',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: ` ${repo}`, [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /DSH_COWORK_LOCAL_REPO_PATH must not have leading or trailing whitespace/u,
        },
        {
          name: 'local trailing whitespace',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: paddedRepo, [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /DSH_COWORK_LOCAL_REPO_PATH must not have leading or trailing whitespace/u,
        },
        {
          name: 'repository trailing whitespace',
          extra: { [REPOSITORY_REPOSITORY_VARIABLE]: paddedRepo },
          expected: /HEAVY_REPO_PATH must not have leading or trailing whitespace/u,
        },
        {
          name: 'local newline',
          extra: { [LOCAL_REPOSITORY_VARIABLE]: '/a\nb', [REPOSITORY_REPOSITORY_VARIABLE]: fallback },
          expected: /DSH_COWORK_LOCAL_REPO_PATH must not contain control characters/u,
        },
        {
          name: 'repository missing path',
          extra: { [REPOSITORY_REPOSITORY_VARIABLE]: join(directory, 'absent-repo') },
          expected: /local repository not found at .*HEAVY_REPO_PATH/u,
        },
      ]
      for (const entry of cases) {
        const outcome = run(entry.extra)
        assert.equal(outcome.result.status, 1, `${file} ${entry.name}: ${outcome.result.stdout}`)
        assert.match(`${outcome.result.stdout}${outcome.result.stderr}`, entry.expected, `${file} ${entry.name}`)
        assert.equal(readFileSync(outcome.githubEnv, 'utf8'), '', `${file} ${entry.name} must not export a failed path`)
      }
    })
  }
})
