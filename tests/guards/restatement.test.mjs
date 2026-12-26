import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { restatementProblems } from '../../tools/restatement-check.mjs'

/**
 * The restatement guard.
 *
 * Rules keep reappearing in a second wording: how to choose pre-push evidence,
 * how often a failing command may be retried, how secrets and `.env` are
 * handled, and the four orchestration rules the dispatcher-sessions skill owns
 * (context caps, super mode, baseline sync, and the host budget). The owner
 * keeps the rule, every other current document links it, and history (plans,
 * notes, postmortems) is exempt because it records what was true then. The
 * guard proves each matcher can go red, that the owner is exempt, that a plain
 * link stays green, that the secret rule is scoped to the orchestration layer,
 * and that the live current-state tree carries no copy.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

/** The verdict for one synthetic document under its own path. */
function problemsIn(path, text) {
  return restatementProblems([{ path, text }]).join('\n')
}

test('a copied retry count is red and a pointer to the root rule is green', () => {
  assert.match(problemsIn('docs/agent-teams.md', '命令失败后最多重试两次。\n'), /restates retry-count \(Chinese retry count\)/u)
  assert.match(problemsIn('docs/agent-teams.md', 'After one honest retry, stop and diagnose.\n'), /restates retry-count \(English retry count\)/u)
  assert.match(problemsIn('docs/agent-teams.md', '同一命令连续两次相同失败后，检查证据而不是第三次运行。\n'), /restates retry-count/u)
  assert.deepEqual(restatementProblems([{ path: 'docs/agent-teams.md', text: '失败时按根 AGENTS.md 的重试规则处理。\n' }]), [])
})

test('a co-located pre-push command list is red and the owning skill is exempt', () => {
  const block = '先跑 `npm run dev:change-scope -- --base <verified-base>`，再跑 `npm run gates -- pr --base <verified-base>`。\n'
  assert.match(problemsIn('docs/agent-teams.md', block), /restates pre-push-selection \(change-scope and the pr aggregate in one block\)/u)
  assert.deepEqual(restatementProblems([{ path: '.agents/skills/pre-push-checks/SKILL.md', text: block }]), [])
  assert.deepEqual(restatementProblems([{ path: '.agents/skills/dispatcher-sessions/assets/dispatcher.md', text: '推送前按 pre-push-checks 技能选择证据。\n' }]), [])
})

test('a copied secret-handling instruction is red only in the orchestration layer', () => {
  const copy = '不读取或回显 .env、secrets/ 与私钥。\n'
  assert.match(problemsIn('.agents/skills/dispatcher-sessions/assets/dispatcher.md', copy), /restates secret-handling \(do not read\/echo \.env\)/u)
  assert.deepEqual(restatementProblems([{ path: 'docs/agent-teams.md', text: copy }]), [])
})

test('the four orchestration rules reject copies but accept the owner and a link', () => {
  const copies = [
    ['docs/other.md', 'The default cap pair is 300k/400k and the execution pair is 450k/500k.\n', 'context-caps'],
    ['.agents/skills/other/SKILL.md', 'Super mode is `danger-full-access` with approval `never`.\n', 'super-mode'],
    ['docs/other.md', 'A base advance is not a re-review; overlap needs `git merge origin/main`.\n', 'baseline-sync'],
    ['AGENTS.md', 'At most two heavy execution sessions per host; the second host is 127.0.0.1:3081.\n', 'host-budget'],
  ]
  for (const [path, text, rule] of copies) {
    assert.match(problemsIn(path, text), new RegExp(`restates ${rule}`, 'u'))
    assert.deepEqual(restatementProblems([{ path: '.agents/skills/dispatcher-sessions/SKILL.md', text }]), [],
      `${rule} owner must be exempt`)
    assert.deepEqual(restatementProblems([{
      path,
      text: 'See [the owning section](../.agents/skills/dispatcher-sessions/SKILL.md#choose-the-mode).\n',
    }]), [], `${rule} link must stay green`)
  }
})

test('the four orchestration rules cover other skills and docs but not product subsystem references', () => {
  assert.match(problemsIn('.agents/skills/other/SKILL.md', 'The default cap pair is 300k/400k.\n'), /restates context-caps/u)
  assert.deepEqual(restatementProblems([{ path: 'docs/subsystems/context.md', text: '默认上限 300,000 / 400,000；执行会话 450,000 / 500,000。\n' }]), [])
})

test('compact cap pairs are red outside the owner and the profile is excluded only for context caps', () => {
  assert.match(problemsIn('docs/other.md', '默认上限 30/40 万；执行会话用 45/50 万。\n'), /restates context-caps/u)
  const profilePath = '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'
  assert.deepEqual(restatementProblems([{ path: profilePath, text: '默认上限 30/40 万。\n' }]), [])
  assert.match(problemsIn(profilePath, 'Super mode is `danger-full-access` with approval `never`.\n'), /restates super-mode/u)
})

test('the CLI prints a PASS for restatement on this tree', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS restatement$/m)
  assert.doesNotMatch(result.stdout, /^FAIL restatement$/m)
})
