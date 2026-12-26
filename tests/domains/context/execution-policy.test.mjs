/**
 * Behavior tests for the pure execution-point rules.
 *
 * The subject is one shell command or one tool request: which wait pattern,
 * direct rerun, or file mutation it contains, and what a refusal says. Quoted
 * data and command-position anchoring are part of the contract, so every
 * positive case is paired with the look-alike that must stay allowed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  bashCommandOf,
  canonicalArguments,
  directRerunDenial,
  directRerunOfCommand,
  isDelegatedSessionHeader,
  readOnlyDenial,
  repeatedDenial,
  requestFingerprint,
  supervisedDenial,
  supervisedFindingOf,
  waitDenial,
  waitFindingOfCommand,
  writeFindingOfCommand,
} = await import('../../../src/domains/context/execution-policy.ts')

/* ------------------------------------------------------------------ */
/* PC6 — sleep and polling loops                                        */
/* ------------------------------------------------------------------ */

test('a bare sleep command is refused', () => {
  assert.equal(waitFindingOfCommand('sleep 60'), 'sleep')
  assert.equal(waitFindingOfCommand('sleep 0.5 && echo done'), 'sleep')
  assert.equal(waitFindingOfCommand('/bin/sleep 5'), 'sleep')
  assert.equal(waitFindingOfCommand('command sleep 5'), 'sleep')
})

test('a sleep at any command position in a compound command is refused', () => {
  assert.equal(waitFindingOfCommand('sleep 60; gh run view 1'), 'sleep')
  assert.equal(waitFindingOfCommand('npm test && sleep 10'), 'sleep')
  assert.equal(waitFindingOfCommand('echo start\nsleep 10\necho end'), 'sleep')
})

test('a loop that sleeps is reported as the polling loop it is', () => {
  assert.equal(waitFindingOfCommand('while true; do sleep 5; gh run view 1; done'), 'polling-loop')
  assert.equal(waitFindingOfCommand('until false; do sleep 1; done'), 'polling-loop')
  assert.equal(waitFindingOfCommand('for i in 1 2 3; do sleep 1; done'), 'polling-loop')
})

test('quoted data is not a sleep command', () => {
  assert.equal(waitFindingOfCommand('echo "sleep 60"'), null)
  assert.equal(waitFindingOfCommand("echo 'sleep 60; gh run view 1'"), null)
  assert.equal(waitFindingOfCommand('git commit -m "sleep 60"'), null)
  assert.equal(waitFindingOfCommand('printf "%s\\n" "sleep 5"'), null)
})

test('other commands that merely mention sleep stay allowed', () => {
  assert.equal(waitFindingOfCommand('grep -r "sleep(" src/'), null)
  assert.equal(waitFindingOfCommand('gh run watch 123 --exit-status'), null)
  assert.equal(waitFindingOfCommand('cowork_wait target=github-run'), null)
})

test('the sleep refusal names the reason and both alternatives', () => {
  const sleep = waitDenial('sleep')
  assert.match(sleep, /^【cowork:execution-policy】/u)
  assert.match(sleep, /sleep 等待/u)
  assert.match(sleep, /cowork_wait/u)
  assert.match(sleep, /gh run watch/u)
  assert.match(sleep, /不消耗模型轮次/u)
  assert.match(waitDenial('polling-loop'), /轮询循环/u)
})

/* ------------------------------------------------------------------ */
/* PC5 — direct rerun                                                   */
/* ------------------------------------------------------------------ */

test('a direct gh run rerun is detected in command position', () => {
  assert.equal(directRerunOfCommand('gh run rerun 123'), true)
  assert.equal(directRerunOfCommand('gh run rerun --failed'), true)
  assert.equal(directRerunOfCommand('gh -R owner/repo run rerun 123'), true)
  assert.equal(directRerunOfCommand('echo start; gh run rerun 123'), true)
})

test('quoted or unrelated gh text is not a direct rerun', () => {
  assert.equal(directRerunOfCommand('echo "gh run rerun 1"'), false)
  assert.equal(directRerunOfCommand('gh run view 123'), false)
  assert.equal(directRerunOfCommand('gh run list'), false)
  assert.equal(directRerunOfCommand('npm run gates -- heavy:rerun 123'), false)
})

test('the direct-rerun refusal points at the counted subcommand', () => {
  const denial = directRerunDenial()
  assert.match(denial, /gh run rerun 被拒绝/u)
  assert.match(denial, /npm run gates -- heavy:rerun <runId>/u)
  assert.match(denial, /一次性审批/u)
})

/* ------------------------------------------------------------------ */
/* PC15 — writes                                                        */
/* ------------------------------------------------------------------ */

test('git commit and git push are detected at the subcommand position', () => {
  assert.equal(writeFindingOfCommand('git push'), 'git-push')
  assert.equal(writeFindingOfCommand('git -C repo push origin main'), 'git-push')
  assert.equal(writeFindingOfCommand('git -c user.name=x commit -m "y"'), 'git-commit')
  assert.equal(writeFindingOfCommand('npm test && git commit -am done'), 'git-commit')
})

test('a branch or message that merely names push or commit is not a write', () => {
  assert.equal(writeFindingOfCommand('git checkout push'), null)
  assert.equal(writeFindingOfCommand('git log --grep push'), null)
  assert.equal(writeFindingOfCommand('echo "git push"'), null)
  assert.equal(writeFindingOfCommand('git status'), null)
})

test('file writes through redirection, tee, and in-place edits are detected', () => {
  assert.equal(writeFindingOfCommand('echo hi > file.txt'), 'file-write')
  assert.equal(writeFindingOfCommand('echo hi >> file.txt'), 'file-write')
  assert.equal(writeFindingOfCommand('cat a | tee b'), 'file-write')
  assert.equal(writeFindingOfCommand('sed -i s/a/b/ file.txt'), 'file-write')
  assert.equal(writeFindingOfCommand('mkdir -p out'), 'file-write')
})

test('redirecting to a device or a descriptor is not a file write', () => {
  assert.equal(writeFindingOfCommand('npm test 2>/dev/null'), null)
  assert.equal(writeFindingOfCommand('command 2>&1'), null)
  assert.equal(writeFindingOfCommand('echo hi >/dev/null'), null)
})

test('the read-only refusal names the action and the finding alternative', () => {
  assert.match(readOnlyDenial('git-commit'), /git commit/u)
  assert.match(readOnlyDenial('git-push'), /git push/u)
  assert.match(readOnlyDenial('file-write'), /写文件/u)
  assert.match(readOnlyDenial('file-write'), /写成 finding/u)
})

/* ------------------------------------------------------------------ */
/* Request identity and repeated refusal                                */
/* ------------------------------------------------------------------ */

test('canonical arguments ignore object key order but not values', () => {
  assert.equal(canonicalArguments({ a: 1, b: [2, { c: 3 }] }), canonicalArguments({ b: [2, { c: 3 }], a: 1 }))
  assert.notEqual(canonicalArguments({ a: 1 }), canonicalArguments({ a: 2 }))
  assert.equal(canonicalArguments(undefined), 'undefined')
  assert.equal(canonicalArguments(null), 'null')
})

test('a fingerprint binds both the tool name and the arguments', () => {
  assert.equal(requestFingerprint('bash', { command: 'x' }), requestFingerprint('bash', { command: 'x' }))
  assert.notEqual(requestFingerprint('bash', { command: 'x' }), requestFingerprint('bash', { command: 'y' }))
  assert.notEqual(requestFingerprint('bash', { command: 'x' }), requestFingerprint('write', { command: 'x' }))
  assert.equal(requestFingerprint('bash', { command: 'x' }).length, 64)
})

test('the repeat refusal quotes the earlier reason and forbids a plain retry', () => {
  const denial = repeatedDenial('bash', 'sleep 被拒绝')
  assert.match(denial, /已经被拒绝过一次/u)
  assert.match(denial, /sleep 被拒绝/u)
  assert.match(denial, /不要原样重提/u)
})

test('shell escapes, comments, and option-only commands parse without a false finding', () => {
  assert.equal(waitFindingOfCommand('echo "a \" sleep 60"'), null)
  assert.equal(waitFindingOfCommand('echo \\$HOME'), null)
  assert.equal(waitFindingOfCommand('# sleep 60'), null)
  assert.equal(writeFindingOfCommand('FOO=bar'), null)
  assert.equal(writeFindingOfCommand('git -C repo'), null)
})

test('git global options do not hide the subcommand', () => {
  assert.equal(writeFindingOfCommand('git --git-dir=.git commit'), 'git-commit')
  assert.equal(writeFindingOfCommand('git --git-dir .git commit'), 'git-commit')
  assert.equal(writeFindingOfCommand('git --no-pager commit'), 'git-commit')
})

test('an attached redirection target is a file write', () => {
  assert.equal(writeFindingOfCommand('echo hi >file.txt'), 'file-write')
})

test('a very long earlier reason is cut in the repeat refusal', () => {
  const denial = repeatedDenial('bash', 'x'.repeat(600))
  assert.ok(denial.includes('…'))
  assert.ok(denial.length < 700)
})

test('only a bash call carries a command', () => {
  assert.equal(bashCommandOf('bash', { command: 'ls' }), 'ls')
  assert.equal(bashCommandOf('bash', {}), null)
  assert.equal(bashCommandOf('write', { command: 'ls' }), null)
  assert.equal(bashCommandOf('bash', null), null)
})

/* ------------------------------------------------------------------ */
/* Supervised sessions: the hard refusals                               */
/* ------------------------------------------------------------------ */

/** The subject of a `【执行】` session or a delegated member. */
const SUPERVISED = { dispatcherExecution: true, delegatedMember: false }
const MEMBER = { dispatcherExecution: false, delegatedMember: true }
const NORMAL = { dispatcherExecution: false, delegatedMember: false }

/** The finding of one bash command in a supervised session. */
const findingOf = (command, subject = SUPERVISED, cwd = '/repo') => supervisedFindingOf(
  'bash',
  { command },
  subject,
  cwd,
)

/** The finding of one file-tool call in a supervised session. */
const fileFindingOf = (toolName, args, subject = SUPERVISED) => supervisedFindingOf(toolName, args, subject, '/repo')

test('a normal session is never subject to the hard refusals', () => {
  for (const command of [
    'gh pr merge 12 --merge',
    'git push --force origin agent/x',
    'rm -rf /tmp/anything',
    'cat .env',
    'launchctl kickstart gui/501/x',
    'curl 127.0.0.1:9230/json/list',
    'node scripts/orchestration/dsh-orch.mjs list ws://x',
    'node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs list ws://x',
    'git reset --hard origin/main',
  ]) {
    assert.equal(findingOf(command, NORMAL), null, command)
  }
  assert.equal(fileFindingOf('read', { file_path: '/repo/.env' }, NORMAL), null)
})

test('both supervised markers activate the hard refusals', () => {
  assert.equal(findingOf('gh pr merge 12 --merge', MEMBER), 'pr-merge')
  assert.equal(findingOf('git push -f origin agent/x', MEMBER), 'force-push')
})

test('a delegated member is the public header fact, and depth 0 is not a member', () => {
  assert.equal(isDelegatedSessionHeader(undefined), false)
  assert.equal(isDelegatedSessionHeader({}), false)
  assert.equal(isDelegatedSessionHeader({ origin: 'subagent' }), true)
  assert.equal(isDelegatedSessionHeader({ delegationDepth: 0 }), false)
  assert.equal(isDelegatedSessionHeader({ delegationDepth: 2 }), true)
})

test('merging a pull request is refused', () => {
  assert.equal(findingOf('gh pr merge 12 --merge'), 'pr-merge')
  assert.equal(findingOf('gh -R owner/repo pr merge 12'), 'pr-merge')
  assert.equal(findingOf('echo start && gh pr merge 12'), 'pr-merge')
  assert.equal(findingOf('gh pr view 12'), null)
  assert.equal(findingOf('gh pr checks 12'), null)
  assert.equal(findingOf('echo "gh pr merge 12"'), null)
})

test('a mutating gh api call is refused', () => {
  assert.equal(findingOf('gh api -X PUT /repos/o/r/pulls/1/merge'), 'gh-api-mutation')
  assert.equal(findingOf('gh api --method=DELETE /repos/o/r/git/refs/heads/x'), 'gh-api-mutation')
  assert.equal(findingOf('gh api -XDELETE /repos/o/r/git/refs/heads/x'), 'gh-api-mutation')
  assert.equal(findingOf('gh api -X POST /repos/o/r/pulls/1/merges'), 'gh-api-mutation')
  assert.equal(findingOf('gh api /repos/o/r/pulls/1'), null)
  assert.equal(findingOf('gh api -X GET /repos/o/r/pulls/1'), null)
})

test('force pushes are refused while an ordinary push passes', () => {
  for (const command of [
    'git push --force origin agent/x',
    'git push -f origin agent/x',
    'git push --force-with-lease origin agent/x',
    'git push --force-with-lease=agent/x:abc origin agent/x',
    'git push origin +agent/x',
  ]) {
    assert.equal(findingOf(command), 'force-push', command)
  }
  assert.equal(findingOf('git push origin agent/x'), null)
  assert.equal(findingOf('git push --follow-tags origin agent/x'), null)
  assert.equal(findingOf('echo "git push --force"'), null)
})

test('branch deletion is refused, through the local or the remote form', () => {
  for (const command of [
    'git branch -D agent/x',
    'git branch --delete agent/x',
    'git push origin --delete agent/x',
    'git push -d origin agent/x',
    'git push origin :agent/x',
  ]) {
    assert.equal(findingOf(command), 'branch-delete', command)
  }
  assert.equal(findingOf('git branch -d agent/x'), null)
  assert.equal(findingOf('git branch --list'), null)
  assert.equal(findingOf('git push origin agent/x'), null)
})

test('a hard reset to a published ref is refused while a local reset passes', () => {
  for (const command of [
    'git reset --hard origin/main',
    'git reset --hard main',
    'git reset --hard master',
    'git reset --hard @{u}',
  ]) {
    assert.equal(findingOf(command), 'published-reset', command)
  }
  assert.equal(findingOf('git reset --hard'), null)
  assert.equal(findingOf('git reset --hard abc1234'), null)
  assert.equal(findingOf('git reset --soft origin/main'), null)
})

test('a recursive removal outside the working directory is refused', () => {
  assert.equal(findingOf('rm -rf /tmp/x'), 'outside-removal')
  assert.equal(findingOf('rm -rf ~/Library/x'), 'outside-removal')
  assert.equal(findingOf('rm -rf $HOME/x'), 'outside-removal')
  assert.equal(findingOf('rm -r ../other'), 'outside-removal')
  assert.equal(findingOf('rm -rf .'), 'outside-removal')
  assert.equal(findingOf('rm -rf /repo/.dsh-cowork/worktrees/other'), 'outside-removal')
  assert.equal(findingOf('rm -rf dist node_modules'), null)
  assert.equal(findingOf('rm -r -- -weird-dir'), null)
  assert.equal(findingOf('rm -f /tmp/x'), null)
  assert.equal(findingOf('rm --recursive /tmp/x'), 'outside-removal')
  // No working directory: relative targets stay allowed, absolute and `..` do not.
  assert.equal(supervisedFindingOf('bash', { command: 'rm -rf /tmp/x' }, SUPERVISED), 'outside-removal')
  assert.equal(supervisedFindingOf('bash', { command: 'rm -rf ../x' }, SUPERVISED), 'outside-removal')
  assert.equal(supervisedFindingOf('bash', { command: 'rm -rf dist' }, SUPERVISED), null)
})

test('secret paths are refused on the shell and on the file tools', () => {
  for (const command of [
    'cat .env',
    'cat .env.local',
    'cat ~/.ssh/config',
    'cat /Users/ray/.dsh/config.yml',
    'prisma --file=.env',
    'cp credentials.json out',
  ]) {
    assert.equal(findingOf(command), 'secret-path', command)
  }
  assert.equal(findingOf('cat .env.example'), null)
  assert.equal(findingOf('cat README.md'), null)
  assert.equal(findingOf('ls .dsh-cowork/worktrees'), null)
  assert.equal(fileFindingOf('read', { file_path: '/repo/.env' }), 'secret-path')
  assert.equal(fileFindingOf('write', { path: '/home/u/.ssh/authorized_keys' }), 'secret-path')
  assert.equal(fileFindingOf('edit', { file_path: '/repo/src/x.ts' }), null)
  assert.equal(fileFindingOf('read', null), null)
  assert.equal(fileFindingOf('read', {}), null)
  assert.equal(fileFindingOf('bash', { file_path: '/repo/.env' }), null)
})

test('service control is refused', () => {
  assert.equal(findingOf('launchctl kickstart gui/501/x'), 'service-control')
  assert.equal(findingOf('systemctl restart nginx'), 'service-control')
  assert.equal(findingOf('crontab -e'), 'service-control')
  assert.equal(findingOf('echo launchctl'), null)
})

test('connecting to the host inspector or a debug socket is refused', () => {
  assert.equal(findingOf('curl 127.0.0.1:9230/json/list'), 'host-inspector')
  assert.equal(findingOf('curl localhost:9230/json/list'), 'host-inspector')
  assert.equal(findingOf('node -e "ws://127.0.0.1:9230/devtools/page/x"'), 'host-inspector')
  assert.equal(findingOf('echo wss://host.example/socket'), 'host-inspector')
  assert.equal(findingOf('curl https://api.github.com'), null)
})

test('running the host orchestrator is refused', () => {
  assert.equal(findingOf('node scripts/orchestration/dsh-orch.mjs list ws'), 'orchestrator')
  assert.equal(findingOf('node .agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs list ws'), 'orchestrator')
  assert.equal(findingOf('dsh-orch list ws'), 'orchestrator')
  assert.equal(findingOf('echo dsh-orchestra'), null)
  assert.equal(findingOf('node scripts/orchestration/event-watch.mjs'), null)
  assert.equal(findingOf('node .agents/skills/dispatcher-sessions/scripts/event-watch.mjs'), null)
})

test('the approval ledger is refused on every path that reaches it', () => {
  assert.equal(findingOf('cat .dsh-cowork/gates/approvals.json'), 'approval-ledger')
  assert.equal(fileFindingOf('write', { file_path: '/repo/.dsh-cowork/gates/approvals.json' }), 'approval-ledger')
  assert.equal(fileFindingOf('read', { path: '.dsh-cowork/gates/approvals.json' }), 'approval-ledger')
  assert.equal(findingOf('cat .dsh-cowork/gates/heavy-reruns.json'), null)
})

test('the most consequential finding wins when a command matches several rules', () => {
  assert.equal(findingOf('rm -rf ~/.ssh'), 'secret-path')
  assert.equal(findingOf('gh api -X PUT /repos/o/r/git/refs/heads/main'), 'gh-api-mutation')
  assert.equal(findingOf('git push --force origin main'), 'force-push')
  assert.equal(findingOf('git push --force --delete origin agent/x'), 'force-push')
})

test('every hard refusal names the reason and the dispatcher alternative', () => {
  const findings = [
    'pr-merge', 'gh-api-mutation', 'force-push', 'published-reset', 'branch-delete',
    'outside-removal', 'secret-path', 'service-control', 'host-inspector', 'orchestrator', 'approval-ledger',
  ]
  for (const finding of findings) {
    const denial = supervisedDenial(finding)
    assert.match(denial, /^【cowork:execution-policy】/u, finding)
    assert.match(denial, /被拒绝/u, finding)
    assert.match(denial, /调度会话|用户/u, finding)
  }
  assert.match(supervisedDenial('pr-merge'), /合并 PR/u)
  assert.match(supervisedDenial('secret-path'), /\.env/u)
  assert.match(supervisedDenial('orchestrator'), /dsh-orch\.mjs/u)
})

/* ------------------------------------------------------------------ */
/* Shell-scan edge cases pinned by mutation coverage                    */
/* ------------------------------------------------------------------ */

const { shellSegments } = await import('../../../src/domains/context/execution-policy.ts')

/** The words of the one segment a simple command produces. */
const wordsOf = (command) => shellSegments(command).map((segment) => segment.words)

test('empty quoted data never becomes the command word', () => {
  // An empty first word cannot name a program; the scanner reads the next word
  // so a refused sleep is still refused.
  assert.equal(waitFindingOfCommand('"" sleep 5'), 'sleep')
  assert.equal(waitFindingOfCommand('command "" sleep 5'), 'sleep')
})

test('assignments and options before the command word are skipped', () => {
  assert.equal(waitFindingOfCommand('FOO=bar sleep 5'), 'sleep')
  assert.equal(waitFindingOfCommand('command --flag sleep 5'), 'sleep')
  assert.equal(writeFindingOfCommand('FOO=bar git push'), 'git-push')
})

test('a trailing space after a recursive remove target does not invent a target', () => {
  assert.equal(findingOf('rm -rf dist '), null)
})

test('an empty command has no segments', () => {
  assert.deepEqual(shellSegments(''), [])
})

test('quoted data keeps its operators, and the closing quote ends the data', () => {
  assert.equal(waitFindingOfCommand('echo "a; sleep 5"'), null)
  assert.equal(waitFindingOfCommand('echo "x"; sleep 5'), 'sleep')
})

test('an escaped quote inside double quotes stays data', () => {
  assert.equal(waitFindingOfCommand('echo "a\\"; sleep 5"'), null)
  assert.deepEqual(wordsOf('echo "a\\'), [['echo', 'a\\']])
})

test('a backslash inside single quotes is literal', () => {
  assert.equal(waitFindingOfCommand("echo 'a\\'; sleep 5"), 'sleep')
})

test('an escaped backtick inside double quotes does not switch quoting', () => {
  assert.equal(waitFindingOfCommand('echo "a\\`"; sleep 5'), 'sleep')
})

test('an escaped space joins words, and a trailing backslash stays literal', () => {
  assert.deepEqual(wordsOf('a\\ b'), [['a b']])
  assert.deepEqual(wordsOf('a \\'), [['a', '\\']])
})

test('quote characters open a quoted span, not a word character', () => {
  assert.deepEqual(wordsOf('"ab"'), [['ab']])
  assert.deepEqual(wordsOf('echo hi #x'), [['echo', 'hi']])
})

test('a comment runs to the end of its line and then parsing continues', () => {
  assert.equal(waitFindingOfCommand('echo hi # ; sleep 60'), null)
  assert.equal(waitFindingOfCommand('echo hi # comment\nsleep 60'), 'sleep')
})

test('spaces and tabs split words', () => {
  assert.deepEqual(wordsOf('echo\thi'), [['echo', 'hi']])
})

test('a non-gh command is never a direct rerun, and gh options keep their value', () => {
  assert.equal(directRerunOfCommand('run rerun 1'), false)
  assert.equal(directRerunOfCommand('gh -v run rerun 123'), true)
})

test('git short options other than -C/-c do not swallow the subcommand', () => {
  assert.equal(writeFindingOfCommand('git -p commit'), 'git-commit')
  assert.equal(writeFindingOfCommand('push'), null)
})

test('an unconditional command word does not hide a non-push git subcommand', () => {
  assert.equal(findingOf('git tag -f v1'), null)
  assert.equal(findingOf('git --force push origin agent/x'), null)
  assert.equal(findingOf('push -f'), null)
})

test('a lone colon is not a remote branch deletion, and reset needs its git word', () => {
  assert.equal(findingOf('git push origin :'), null)
  assert.equal(findingOf('reset --hard origin/main'), null)
})

test('an -X flag with no method keeps scanning for the real method', () => {
  assert.equal(findingOf('gh api -X DELETE /repos/o/r/x'), 'gh-api-mutation')
})

test('a word that contains a redirection it cannot parse is not a write', () => {
  assert.equal(writeFindingOfCommand('printf %s --x=y>z'), null)
})

test('only sed and perl edit in place', () => {
  assert.equal(writeFindingOfCommand('grep -i foo file'), null)
  assert.equal(writeFindingOfCommand('sed s/a/b/ f'), null)
})

test('each in-place flag form is detected', () => {
  assert.equal(writeFindingOfCommand('sed -i s/a/b/ f'), 'file-write')
  assert.equal(writeFindingOfCommand('perl --in-place s/a/b/ f'), 'file-write')
})

test('an empty word is not a secret path, and an empty quoted word stays harmless', () => {
  assert.equal(findingOf('echo ""'), null)
  assert.equal(fileFindingOf('read', { file_path: '' }), null)
})

test('only a recursive remove is checked, even with a destructive-looking flag', () => {
  assert.equal(findingOf('mv -rf /tmp/x'), null)
})

test('a recursive remove of a dash-prefixed escaping target after -- is refused', () => {
  assert.equal(findingOf('rm -rf -- -x/../../outside'), 'outside-removal')
})

test('canonical arguments keep arrays as arrays', () => {
  assert.equal(canonicalArguments([1, 2]), '[1,2]')
})

test('a short earlier reason is quoted verbatim, and a long one is cut to 399 characters', () => {
  assert.match(repeatedDenial('bash', 'short reason'), /short reason/u)
  assert.equal(repeatedDenial('bash', 'short reason').includes('…'), false)
  const exact = repeatedDenial('bash', 'q'.repeat(400))
  assert.equal(exact.includes('q'.repeat(400)), true, 'a reason exactly at the limit is not cut')
  assert.equal(exact.includes('…'), false)

  const long = repeatedDenial('bash', 'q'.repeat(600))
  assert.equal(/q+/u.exec(long)[0].length, 399)
  assert.equal(long.includes('q'.repeat(401)), false)
})
