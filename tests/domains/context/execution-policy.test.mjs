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
  readOnlyDenial,
  repeatedDenial,
  requestFingerprint,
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
