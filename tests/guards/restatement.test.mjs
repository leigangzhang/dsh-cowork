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


test('the four orchestration rules match concept combinations across wordings, not fixed phrases', () => {
  const cases = [
    // context caps: a known pair of normalized numbers plus handoff/stop/cap wording
    ['context-caps', 'Hand over at 300,000 tokens and stop at 400,000 tokens.\n'],
    ['context-caps', 'The session stops at 450k; hand it over at 500k.\n'],
    ['context-caps', 'Cap the default run at 300000 and the hard stop at 400000.\n'],
    ['context-caps', '到 30 万交接，到 40 万停止。\n'],
    ['context-caps', '默认上限 300,000，达到 400,000 就停止。\n'],
    ['context-caps', '执行会话 45/50 万：到 45 万交接，到 50 万停止。\n'],
    // super mode: the preset or super mode plus removing the sandbox or approval
    ['super-mode', 'Super mode turns off the file sandbox and skips host approval.\n'],
    ['super-mode', 'danger-full-access disables sandbox checks and never asks for approval.\n'],
    ['super-mode', 'In super mode there is no file sandbox and no approval prompt.\n'],
    ['super-mode', '超级权限模式下可取消文件沙箱，同时跳过宿主审批。\n'],
    ['super-mode', '开启超级权限会关闭沙箱并省去审批提示。\n'],
    ['super-mode', 'danger-full-access 移除了文件沙箱和宿主审批。\n'],
    // baseline sync: the target branch moved + reviewed content/diff + how the review is handled
    ['baseline-sync', 'When the target branch moves, keep the existing verdict if none of the files already reviewed changed.\n'],
    ['baseline-sync', 'After main advances, reuse the existing review when the reviewed diff did not change.\n'],
    ['baseline-sync', 'The base branch updated: if no reviewed path overlaps, keep the old verdict.\n'],
    ['baseline-sync', 'When the plan branch advances, request a delta review only for the reviewed files that changed.\n'],
    ['baseline-sync', '目标分支前进后，若已审文件没有变化就沿用原结论。\n'],
    ['baseline-sync', 'main 前进时，检查重叠的已审路径，没有重叠就保留评审结论。\n'],
    ['baseline-sync', '基线更新后需要重新评审已审改动涉及的增量部分。\n'],
    // host budget: per host + a quantity cap + heavy sessions
    ['host-budget', 'Each host runs at most two heavy sessions.\n'],
    ['host-budget', 'No more than 2 heavy execution sessions can run concurrently on a single host.\n'],
    ['host-budget', 'Limit every host to two heavy execution sessions; the rest wait.\n'],
    ['host-budget', '每台宿主机最多并发两个高负载会话，第三个换机器或等待\n'],
    ['host-budget', '每个宿主机上限是两个重执行会话。\n'],
    ['host-budget', '单台机器最多同时跑 2 个重负载会话。\n'],
    ['host-budget', 'A host runs no more than two heavy sessions\n'],
    ['host-budget', 'Per host, at most two resource-intensive sessions.\n'],
    ['baseline-sync', '主分支前进后，已审文件没变就沿用旧结论\n'],
    ['baseline-sync', '目标分支有新提交时，已审文件没变就沿用原结论。\n'],
    ['baseline-sync', 'Plan 前进到新提交后，已审文件没变就沿用原结论。\n'],
    ['baseline-sync', 'The plan changed and was reviewed; reuse the existing verdict.\n'],
    ['baseline-sync', 'The plan changed to a new commit; keep the existing review conclusion for reviewed files.\n'],
    ['context-caps', '到 45 万交接，50 万停止\n'],
    ['context-caps', '会话用到 300k 就交接，400k 必须停\n'],
    ['context-caps', 'Context limits: 10 entries; cap at 30/40 万轮换。\n'],
    ['super-mode', 'With danger-full-access the sandbox is gone and approvals are never asked\n'],
  ]
  for (const [rule, text] of cases) {
    assert.match(problemsIn('docs/other.md', text), new RegExp(`restates ${rule}`, 'u'), text.trim())
  }
  const unrelated = [
    'The screenshot delta review shows a shifted button.\n',
    'The reference [delta review][baseline] explains the screenshot.\n',
    '[delta review][baseline] 只是一条引用。\n',
    '截图差异评审显示按钮偏了。\n',
    'The build ran for 20 minutes and produced three files.\n',
    '本机内存占用约 2.5 GB。\n',
    'AgentTeam members never merge; they hand the PR to the captain.\n',
    'Never approve a wider command to unblock a session.\n',
    'A host process was restarted after the update.\n',
    '审批边界见审批一节，调度会话只做第一道判断。\n',
    'Set the limit to 300k rows.\n',
    'Import 300,000 rows by default and stop at 400,000 rows.\n',
    'permission <WS> <id> danger-full-access sets the preset.\n',
    'The PR diff changed after main moved, so rerun the unit tests.\n',
    'The default batch sizes are 300,000 and 400,000 rows for CSV imports.\n',
    'The test matrix includes danger-full-access. Do not disable the CI sandbox for these tests.\n',
    'Never disable the CI sandbox when testing danger-full-access.\n',
    'Super mode does not disable the sandbox.\n',
    '超级权限不要关闭沙箱。\n',
    'The plan changed after the meeting; update the diagram.\n',
  ]
  for (const text of unrelated) {
    assert.deepEqual(restatementProblems([{ path: 'docs/other.md', text }]), [], text.trim())
  }
})


test('unrelated-unit filtering removes only its own tokens from a context-cap sentence', () => {
  assert.match(
    problemsIn('docs/other.md', 'Context limits: 10 entries; cap at 30/40 万轮换。\n'),
    /restates context-caps/u,
    'a leading 10 entries must not suppress a real 30/40 万 cap pair later in the same sentence',
  )
  assert.match(
    problemsIn('docs/other.md', 'The context keeps 10 entries and stops at 300k/400k tokens.\n'),
    /restates context-caps/u,
  )
  assert.match(
    problemsIn('docs/other.md', 'Context limit stops at 300,000 tokens and 400,000 tokens; the export keeps 10 entries.\n'),
    /restates context-caps/u,
    'a later 10 entries must not suppress the earlier real token cap pair',
  )
  assert.deepEqual(
    restatementProblems([{ path: 'docs/other.md', text: 'Import 300,000 rows by default and stop at 400,000 rows.\n' }]),
    [],
    'row counts that are the cap pair remain unrelated',
  )
  assert.deepEqual(
    restatementProblems([{ path: 'docs/other.md', text: 'The context default is 300,000 rows and stops at 400,000 rows.\n' }]),
    [],
    'context-bearing row counts remain unrelated to real token caps',
  )
})

test('the legacy rules still scan every extension under the original asset path', () => {
  const asset = '.agents/skills/dispatcher-sessions/assets/review-fixture.txt'
  const yamlAsset = '.agents/skills/dispatcher-sessions/assets/review-fixture.yml'
  assert.match(problemsIn(asset, '先跑 `npm run dev:change-scope -- --base x`，再跑 `npm run gates -- pr --base x`。\n'), /restates pre-push-selection/u)
  assert.match(problemsIn(asset, '命令失败后最多重试两次。\n'), /restates retry-count/u)
  assert.match(problemsIn(asset, '不读取或回显 .env、secrets/ 与私钥。\n'), /restates secret-handling/u)
  assert.match(problemsIn(yamlAsset, '不读取或回显 .env、secrets/ 与私钥。\n'), /restates secret-handling/u)
  assert.deepEqual(restatementProblems([{
    path: '.agents/skills/other/fixture.mjs',
    text: '命令失败后最多重试两次。\n先跑 `npm run dev:change-scope -- --base x`，再跑 `npm run gates -- pr --base x`。\n',
  }]), [])
  assert.deepEqual(restatementProblems([{
    path: asset,
    text: 'The default cap pair is 300k/400k and the execution pair is 450k/500k.\n',
  }]), [], 'the new concept rules stay document-only in assets')
})

test('the CLI prints a PASS for restatement on this tree', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS restatement$/m)
  assert.doesNotMatch(result.stdout, /^FAIL restatement$/m)
})
