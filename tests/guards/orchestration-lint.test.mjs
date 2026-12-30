import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROFILE_MEMBER_FIELDS,
  PROFILE_MEMBER_PROVIDER,
  PROTOCOL_LIMITS,
  STAGE_FIELDS,
  contextCapProblems,
  fallbackRouteProblems,
  orchestrationLintProblems,
  profileDriftProblems,
  profileMemberProblems,
  profileTableProblems,
  protocolProblems,
  referenceProblems,
  secretProblems,
  stageFieldProblems,
} from '../../tools/orchestration-lint.mjs'
import { parseYamlSubset } from '../../.agents/skills/dispatcher-sessions/scripts/apply-profile.mjs'
import { GATES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'

/**
 * The `orchestration-lint` guard.
 *
 * The stage template, dispatcher prompt, and AgentTeams profile are read by a
 * model at dispatch time, so a field the dispatcher forgets to fill, a command
 * or gate id that does not exist, an overlong protocol, and a pasted credential
 * are invisible until a run goes wrong. The pure rules run on synthetic inputs
 * here, on the live orchestration assets, and through the CLI that `npm run
 * check` executes, so the gate is proven against both its counterexamples and
 * the tree it judges.
 */
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')

/** Regular files below a repository-relative directory, sorted. */
function walk(rel) {
  const listed = []
  for (const entry of readdirSync(resolve(root, rel), { withFileTypes: true })) {
    const path = `${rel}/${entry.name}`
    if (entry.isDirectory()) listed.push(...walk(path))
    else listed.push(path)
  }
  return listed.sort()
}

/** One profile asset carrying a single protocol under the installed entry id. */
function profileAsset(protocol) {
  return {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: `- id: agent-teams\n  config:\n    profiles:\n      demo:\n        protocol: "${protocol}"\n`,
  }
}

/** The names the live workspace actually declares. */
function liveCatalogues() {
  const packageJson = JSON.parse(read('package.json'))
  return {
    packageScripts: packageJson.scripts ?? {},
    gateIds: GATES.map((gate) => gate.id),
    aggregates: Object.keys(MODES),
    workflowNames: readdirSync(resolve(root, '.github/workflows')),
    fileExists: (rel) => existsSync(resolve(root, rel)),
  }
}

test('the live stage template carries the five fields in order', () => {
  const problems = stageFieldProblems(read('.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md'))
  assert.deepEqual(problems, [])
  assert.deepEqual(STAGE_FIELDS, ['目标', '输入', '预先授权的动作', '完成检查', '报告格式'])
})

test('a stage template missing, repeating, or reordering a field is red', () => {
  const valid = `${STAGE_FIELDS.map((field) => `### ${field}\n\nbody`).join('\n\n')}\n`
  assert.deepEqual(stageFieldProblems(valid), [])

  const missing = valid.replace('### 预先授权的动作\n\nbody\n\n', '')
  assert.match(stageFieldProblems(missing).join('\n'), /missing the required field "预先授权的动作"/u)

  const repeated = `${valid}\n### 报告格式\n\nagain\n`
  assert.match(stageFieldProblems(repeated).join('\n'), /repeats the required field "报告格式" 2 times/u)

  const reordered = `### 输入\n\nbody\n\n${valid.replace('### 输入\n\nbody\n\n', '')}`
  assert.match(stageFieldProblems(reordered).join('\n'), /field "输入" appears before "目标"/u)
})

test('an asset that names a command, workflow, or gate the repository does not have is red', () => {
  const catalogues = {
    packageScripts: { 'check:repo-rules': 'node tools/check-invariants.mjs', gates: 'node tools/gates/cli.mjs' },
    gateIds: ['check-repo-rules'],
    aggregates: ['pr'],
    workflowNames: ['ci.yml'],
    fileExists: (rel) => rel === 'tools/check-invariants.mjs',
  }
  assert.deepEqual(referenceProblems([{
    path: '.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md',
    text: 'npm run check:repo-rules\nnode tools/check-invariants.mjs\n.github/workflows/ci.yml\nnpm run gates -- pr\nnpm run gates -- report\ngates:pr/check-repo-rules\n',
  }], catalogues), [])

  const problems = referenceProblems([{
    path: '.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md',
    text: 'npm run ghost\nnode tools/ghost.mjs\n.github/workflows/ghost.yml\nnpm run gates -- all\ngates:ghost/check-repo-rules\ngates:pr/ghost\n',
  }], catalogues).join('\n')
  assert.match(problems, /npm run ghost is not a declared package script/u)
  assert.match(problems, /node tools\/ghost\.mjs does not exist/u)
  assert.match(problems, /workflow ghost\.yml does not exist/u)
  assert.match(problems, /npm run gates -- all names no declared aggregate/u)
  assert.match(problems, /gates:ghost names no declared aggregate/u)
  assert.match(problems, /gates:pr\/ghost names no declared gate/u)
})

test('a credential-shaped value is reported by file, line, and kind without echoing it', () => {
  const providerKey = ['sk', 'x'.repeat(24)].join('-')
  const githubToken = ['ghp', 'y'.repeat(32)].join('_')
  const problems = secretProblems([{
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: `model: deepseek-flash\nkey: ${providerKey}\ntoken: ${githubToken}\n`,
  }])
  assert.equal(problems.length, 2)
  assert.match(problems[0], /agent-teams\.patch\.yml:2: contains a credential-shaped value \(provider key\)/u)
  assert.match(problems[1], /agent-teams\.patch\.yml:3: contains a credential-shaped value \(GitHub token\)/u)
  for (const problem of problems) {
    assert.ok(!problem.includes(providerKey) && !problem.includes(githubToken), 'a check log must not contain the value')
  }
  assert.deepEqual(secretProblems([{ path: 'x.md', text: 'npm run check:repo-rules\n' }]), [])
  const viaProfileAssets = orchestrationLintProblems({
    assets: [],
    profileAssets: [{ path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml', text: `key: ${providerKey}\n` }],
  }).problems
  assert.ok(viaProfileAssets.some((problem) => problem.includes('credential-shaped')), 'profile credentials must still be scanned when assets are Markdown-only')
})

test('a protocol longer than the plugin shows is red for the captain and for the member', () => {
  const captainOnly = protocolProblems([profileAsset('a'.repeat(PROTOCOL_LIMITS.captain + 1))], { parseYaml: parseYamlSubset }).join('\n')
  assert.match(captainOnly, new RegExp(`captain section is ${String(PROTOCOL_LIMITS.captain + 1)} chars; the captain sees only ${String(PROTOCOL_LIMITS.captain)}`, 'u'))
  assert.doesNotMatch(captainOnly, /a member sees only/u)

  const memberOnlyProtocol = `${'a'.repeat(PROTOCOL_LIMITS.captain)}【成员】${'b'.repeat(PROTOCOL_LIMITS.member)}`
  const memberOnly = protocolProblems([profileAsset(memberOnlyProtocol)], { parseYaml: parseYamlSubset }).join('\n')
  assert.match(memberOnly, new RegExp(`protocol is ${String(memberOnlyProtocol.length)} chars; a member sees only ${String(PROTOCOL_LIMITS.member)}`, 'u'))
  assert.doesNotMatch(memberOnly, /captain section/u)

  assert.match(protocolProblems([{ path: 'x.yml', text: '- id: agent-teams\n  config:\n    profiles: [unterminated\n' }], { parseYaml: parseYamlSubset }).join('\n'), /cannot parse profiles/u)
})

test('every profile check reports a YAML parse failure once in aggregation', () => {
  const malformed = { path: 'x.yml', text: '- id: agent-teams\n  config:\n    profiles: [unterminated\n' }
  const tools = { parseYaml: parseYamlSubset }
  const table = '# AgentTeam\n\n## Choose the profile\n\n| Work shape | Profile |\n|---|---|\n| one | `alpha` |\n'
  for (const [label, run] of [
    ['protocol', () => protocolProblems([malformed], tools)],
    ['member', () => profileMemberProblems([malformed], tools)],
    ['fallback', () => fallbackRouteProblems([malformed], tools)],
    ['table', () => profileTableProblems([malformed], table, tools)],
  ]) {
    const problems = run()
    assert.equal(problems.filter((problem) => problem.includes('cannot parse profiles')).length, 1,
      `${label} check must report the parse failure`)
  }
  const aggregated = orchestrationLintProblems({
    assets: [{
      path: '.agents/skills/dispatcher-sessions/references/agent-team.md',
      text: table,
    }],
    profileAssets: [malformed],
    yaml: tools,
  }).problems
  assert.equal(aggregated.filter((problem) => problem.includes('cannot parse profiles')).length, 1,
    'the same parse failure must not repeat across profile checks')
})

test('the repository profile stays inside the visible protocol limit', () => {
  const asset = { path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml', text: read('.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml') }
  assert.deepEqual(protocolProblems([asset], { parseYaml: parseYamlSubset }), [])
})

/** A synthetic profile asset carrying member rows under one profile. */
function memberProfileAsset(memberRows) {
  return {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: `- id: agent-teams\n  config:\n    memberLlmProvider: deepseek-account\n    profiles:\n      demo:\n        members:\n${memberRows}\n`,
  }
}

/** A synthetic profile asset with optional fallback blocks at each level. */
function fallbackProfileAsset({ top = '', profile = '', member = '' } = {}) {
  return {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: `- id: agent-teams\n  config:\n    memberLlmProvider: deepseek-account\n${top}    profiles:\n      demo:\n${profile}        members:\n          - name: worker\n            provider: deepseek-account\n            model: deepseek-flash\n            reasoning_effort: high\n${member}`,
  }
}

test('a top-level config fallback route is red', () => {
  const asset = fallbackProfileAsset({ top: '    fallback:\n      provider: deepseek-account\n      model: deepseek-flash\n' })
  const problems = fallbackRouteProblems([asset], { parseYaml: parseYamlSubset }).join('\n')
  assert.match(problems, /config\.fallback is forbidden/u)
  assert.match(problems, /switches routes on fallback and clears the reasoning effort/u)
})

test('a profile-level fallback route is red', () => {
  const asset = fallbackProfileAsset({ profile: '        fallback:\n          provider: deepseek-account\n          model: deepseek-flash\n' })
  const problems = fallbackRouteProblems([asset], { parseYaml: parseYamlSubset }).join('\n')
  assert.match(problems, /profile demo fallback is forbidden/u)
})

test('a member-level fallback route is red', () => {
  const asset = fallbackProfileAsset({ member: '            fallback:\n              provider: deepseek-account\n              model: deepseek-flash\n' })
  const problems = fallbackRouteProblems([asset], { parseYaml: parseYamlSubset }).join('\n')
  assert.match(problems, /profile demo member worker fallback is forbidden/u)
})

test('a profile without any fallback route is green for the fallback check', () => {
  assert.deepEqual(fallbackRouteProblems([fallbackProfileAsset()], { parseYaml: parseYamlSubset }), [])
})

test('quoted fallback keys are read as fallback at every level', () => {
  const topDouble = fallbackProfileAsset({ top: '    "fallback":\n      provider: deepseek-account\n      model: deepseek-flash\n' })
  assert.match(
    fallbackRouteProblems([topDouble], { parseYaml: parseYamlSubset }).join('\n'),
    /config\.fallback is forbidden/u,
  )
  const profileSingle = fallbackProfileAsset({ profile: "        'fallback':\n          provider: deepseek-account\n          model: deepseek-flash\n" })
  assert.match(
    fallbackRouteProblems([profileSingle], { parseYaml: parseYamlSubset }).join('\n'),
    /profile demo fallback is forbidden/u,
  )
  const flowMember = {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: '- id: agent-teams\n  config:\n    memberLlmProvider: deepseek-account\n    profiles:\n      demo:\n        members:\n          - { "name": "worker", "provider": "deepseek-account", "model": "deepseek-flash", "reasoning_effort": "high", "fallback": { "provider": "deepseek-account", "model": "deepseek-flash" } }\n',
  }
  assert.match(
    fallbackRouteProblems([flowMember], { parseYaml: parseYamlSubset }).join('\n'),
    /profile demo member worker fallback is forbidden/u,
  )
})

test('every profile member declares provider, model, reasoning_effort, and the account provider', () => {
  assert.deepEqual(PROFILE_MEMBER_FIELDS, ['provider', 'model', 'reasoning_effort'])
  assert.equal(PROFILE_MEMBER_PROVIDER, 'deepseek-account')
  const missing = memberProfileAsset('          - name: worker\n')
  assert.match(profileMemberProblems([missing], { parseYaml: parseYamlSubset }).join('\n'), /missing provider/u)
  assert.match(profileMemberProblems([missing], { parseYaml: parseYamlSubset }).join('\n'), /missing model/u)
  assert.match(profileMemberProblems([missing], { parseYaml: parseYamlSubset }).join('\n'), /missing reasoning_effort/u)

  const quoted = memberProfileAsset('          - name: worker\n            provider: "deepseek-official"\n            model: "deepseek-flash"\n            reasoning_effort: high # still wrong\n')
  assert.match(profileMemberProblems([quoted], { parseYaml: parseYamlSubset }).join('\n'), /provider deepseek-official must be deepseek-account/u)

  const flow = memberProfileAsset('          - { name: worker, provider: deepseek-official, model: deepseek-flash, reasoning_effort: high }\n')
  assert.match(profileMemberProblems([flow], { parseYaml: parseYamlSubset }).join('\n'), /must be deepseek-account/u)

  const valid = memberProfileAsset([
    '          - name: worker',
    '            provider: deepseek-account',
    '            model: deepseek-flash',
    '            reasoning_effort: high',
    '          - { name: judge, provider: "deepseek-account", model: "deepseek-v4-pro", reasoning_effort: max } # comment',
  ].join('\n'))
  assert.deepEqual(profileMemberProblems([valid], { parseYaml: parseYamlSubset }), [])

  const wrongDefault = {
    ...valid,
    text: valid.text.replace('memberLlmProvider: deepseek-account', 'memberLlmProvider: deepseek-official'),
  }
  assert.match(profileMemberProblems([wrongDefault], { parseYaml: parseYamlSubset }).join('\n'), /memberLlmProvider deepseek-official must be deepseek-account/u)
  const missingDefault = {
    ...valid,
    text: valid.text.replace('    memberLlmProvider: deepseek-account\n', ''),
  }
  assert.match(profileMemberProblems([missingDefault], { parseYaml: parseYamlSubset }).join('\n'), /memberLlmProvider is missing/u)
})

test('the profile selection table and the declared profile roster agree in both directions', () => {
  const asset = {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: '- id: agent-teams\n  config:\n    profiles:\n      alpha:\n        members: []\n      beta:\n        members: []\n',
  }
  const table = (rows) => [
    '# AgentTeam',
    '',
    '## Choose the profile',
    '',
    '| Work shape | Profile |',
    '|---|---|',
    ...rows,
    '',
    '## Next section',
    '',
    '| Other shape | `not-a-profile` |',
  ].join('\n')
  assert.deepEqual(profileTableProblems([asset], table(['| one | `alpha` |', '| two | `beta` |']), { parseYaml: parseYamlSubset }), [])
  const missing = profileTableProblems([asset], table(['| one | `alpha` |']), { parseYaml: parseYamlSubset }).join('\n')
  assert.match(missing, /profile table is missing profile beta/u)
  const extra = profileTableProblems([asset], table(['| one | `alpha` |', '| two | `beta` |', '| three | `gamma` |']), { parseYaml: parseYamlSubset }).join('\n')
  assert.match(extra, /profile table names gamma, which is not declared/u)
})

test('the live profile members and selection table satisfy the lint', () => {
  const profileAsset = {
    path: '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml',
    text: read('.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'),
  }
  assert.deepEqual(profileMemberProblems([profileAsset], { parseYaml: parseYamlSubset }), [])
  assert.deepEqual(fallbackRouteProblems([profileAsset], { parseYaml: parseYamlSubset }), [])
  assert.deepEqual(profileTableProblems(
    [profileAsset],
    read('.agents/skills/dispatcher-sessions/references/agent-team.md'),
    { parseYaml: parseYamlSubset },
  ), [])
})

test('installed profile drift is a note by default and a problem only in strict mode', () => {
  assert.deepEqual(profileDriftProblems(undefined, false), { problems: [], notes: [] })

  const missing = profileDriftProblems({ status: 'missing-file', path: '/home/user/cordis.patch.yml' }, false)
  assert.deepEqual(missing.problems, [])
  assert.match(missing.notes[0], /drift check not-applicable/u)

  const consistent = profileDriftProblems({ status: 'consistent', path: '/home/user/cordis.patch.yml' }, false)
  assert.deepEqual(consistent.problems, [])
  assert.match(consistent.notes[0], /matches the source/u)

  const lenient = profileDriftProblems({ status: 'mismatch', path: '/home/user/cordis.patch.yml' }, false)
  assert.deepEqual(lenient.problems, [])
  assert.match(lenient.notes[0], /reported, not blocking/u)

  const strict = profileDriftProblems({ status: 'mismatch', path: '/home/user/cordis.patch.yml' }, true)
  assert.deepEqual(strict.notes, [])
  assert.match(strict.problems[0], /differs from the source/u)
})

test('dispatcher assets use English instructions and retain only the required Chinese literals', () => {
  const directory = '.agents/skills/dispatcher-sessions'
  const literals = [
    '【执行】', '【调度会话', '【用户原话转发】', '【队长】', '【成员】',
    ...STAGE_FIELDS, '转贴自 <会话 id>', '人工决策',
  ]
  for (const path of walk(directory)) {
    let text = read(path)
    for (const literal of literals) text = text.replaceAll(literal, '')
    assert.doesNotMatch(text, /\p{Script=Han}/u, path)
  }
  const skill = read(`${directory}/SKILL.md`)
  assert.match(skill, /Chinese.*user messages.*stage reports.*closeout reports.*dispatch logs.*board comments/u)
  assert.match(read(`${directory}/assets/stages/TEMPLATE.md`), /Write.*reports in Chinese/u)
})

test('parallel teams rotate within the role and stop at the hard limit', () => {
  const path = '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'
  const [{ config: { profiles } }] = parseYamlSubset(read(path))
  const check = captain => {
    assert.match(captain, /Rotate same role at 300k or task change\./u)
    assert.match(captain, /All stop and hand off at 400k/u)
  }
  for (const name of ['impl-review-parallel', 'impl-review-triangle']) {
    const captain = profiles[name].protocol.split('【成员】')[0]
    check(captain)
    const unsafe = captain.replace('All stop and hand off', 'Continue scheduling')
    assert.throws(() => check(unsafe), assert.AssertionError)
  }
  assert.match(profiles['impl-review-parallel'].protocol, /UI: add visual-check.*integration-ready→verify→review/u)
  const triangle = profiles['impl-review-triangle'].protocol
  assert.match(triangle, /Reassign\/cancel open tasks before rotation/u)
  assert.match(triangle, /Uninvolved verify-only rechecks/u)
})

test('Codex review reuse requires a fresh decision for each Task and current submission', () => {
  const rules = read('.agents/skills/dispatcher-sessions/references/review-and-merge.md')
  assert.match(rules, /Reuse the same independent read-only Codex review session/u)
  assert.match(rules, /new Task.*full review/u)
  assert.match(rules, /Task.*base.*head.*diff SHA-256.*reviewer/u)
  assert.match(rules, /Never carry.*verdict/u)
})

test('managed merge examples carry the original key through registration', () => {
  const prompt = read('.agents/skills/dispatcher-sessions/assets/dispatcher.md')
  assert.match(prompt, /Omit the entire `--key` pair for an unkeyed request/u)
  assert.match(prompt, /Never supply a new key during recovery/u)
  for (const action of ['merge', 'merge register']) {
    const example = prompt.split('`').find(text => text.startsWith(`npm run dev:plan -- ${action} <KEY>`))
    assert.ok(example?.endsWith('--key <original-key>'), action)
  }
})

test('the live orchestration assets resolve against the real catalogues', () => {
  const assets = walk('.agents/skills/dispatcher-sessions')
    .filter((path) => path.startsWith('.agents/skills/dispatcher-sessions/assets/') || path.endsWith('.md'))
    .map((path) => ({ path, text: read(path) }))
  const profileAssets = assets.filter((asset) => asset.path.startsWith('.agents/skills/dispatcher-sessions/assets/profiles/') && /\.ya?ml$/u.test(asset.path))
  assert.ok(assets.some((asset) => asset.path === '.agents/skills/dispatcher-sessions/SKILL.md'), 'live lint must scan SKILL.md')
  assert.ok(assets.some((asset) => asset.path.startsWith('.agents/skills/dispatcher-sessions/references/')), 'live lint must scan the skill references')
  assert.ok(assets.some((asset) => asset.path === '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'), 'live lint must scan the profile YAML')
  const result = orchestrationLintProblems({
    assets,
    profileAssets,
    stageTemplate: assets.find((asset) => asset.path === '.agents/skills/dispatcher-sessions/assets/stages/TEMPLATE.md')?.text,
    contextCaps: {
      skillText: read('.agents/skills/dispatcher-sessions/SKILL.md'),
      eventWatchText: read('.agents/skills/dispatcher-sessions/scripts/event-watch.mjs'),
      profileText: profileAssets.map((asset) => asset.text).join('\n'),
    },
    yaml: { parseYaml: parseYamlSubset },
    catalogues: liveCatalogues(),
  })
  assert.deepEqual(result.problems, [])
})

test('context caps must match event-watch and the profile', () => {
  const consistent = {
    skillText: 'The default cap pair is 300k/400k; a marked execution session runs 450k/500k.\n',
    eventWatchText: 'export const CONTEXT_WARN = 450_000\nexport const CONTEXT_STOP = 500_000\n',
    profileText: '30/40 万轮换同 role\n',
  }
  assert.deepEqual(contextCapProblems(consistent), [])
  assert.match(contextCapProblems({ ...consistent, eventWatchText: 'export const CONTEXT_WARN = 460_000\nexport const CONTEXT_STOP = 500_000\n' }).join('\n'), /event-watch\.mjs CONTEXT_WARN\/CONTEXT_STOP/u)
  assert.match(contextCapProblems({ ...consistent, profileText: '35/45 万轮换同 role\n' }).join('\n'), /profile cap numbers/u)
  assert.match(contextCapProblems({ ...consistent, skillText: 'The default cap pair is 300k/400k.\n' }).join('\n'), /do not match|must state/u)
})


test('profile cap numbers are checked per captain protocol in order and normalized', () => {
  const path = '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'
  const skillText = 'The default cap pair is 300k/400k; a marked execution session runs 450k/500k.\n'
  const eventWatchText = 'export const CONTEXT_WARN = 450_000\nexport const CONTEXT_STOP = 500_000\n'
  const profileText = (protocols) => [
    '- id: agent-teams',
    '  config:',
    '    memberLlmProvider: deepseek-account',
    '    profiles:',
    ...protocols.flatMap(([name, protocol]) => [`      ${name}:`, `        protocol: "${protocol}"`]),
    '',
  ].join('\n')
  const problemsFor = (protocols) => {
    const text = profileText(protocols)
    return orchestrationLintProblems({
      assets: [],
      profileAssets: [{ path, text }],
      contextCaps: { skillText, eventWatchText, profileText: text },
      yaml: { parseYaml: parseYamlSubset },
      catalogues: liveCatalogues(),
    }).problems
  }
  assert.deepEqual(problemsFor([['one', '【队长】30/40 万轮换。'], ['two', '【队长】30/40 万轮换。']]), [])
  assert.match(
    problemsFor([['one', '【队长】30/40 万轮换。'], ['two', '【队长】40/30 万轮换。']]).join('\n'),
    /profile two cap numbers \(40\/30 万\)/u,
  )
  assert.match(
    problemsFor([['one', '【队长】30/40 万轮换。'], ['two', '【队长】20k/50k 轮换。']]).join('\n'),
    /profile two cap numbers \(2\/5 万\)/u,
  )
  assert.deepEqual(problemsFor([['one', '【队长】30/40 万轮换。'], ['two', '【队长】300k/400k 轮换。']]), [])
  assert.deepEqual(problemsFor([['one', '【队长】同角色<30 万续用，30 万换对象，40 万硬停。']]), [])
  assert.match(
    problemsFor([['one', '【队长】30/40 万轮换，50 万硬停。']]).join('\n'),
    /profile one cap numbers \(30\/40\/50 万\)/u,
  )
  assert.match(
    problemsFor([['one', '【队长】50 万硬停，30/40 万轮换。']]).join('\n'),
    /profile one cap numbers \(50\/30\/40 万\)/u,
  )
  assert.match(
    problemsFor([['one', '【队长】30/40 万轮换，40 万交接，30 万硬停。']]).join('\n'),
    /profile one cap numbers \(30\/40\/40\/30 万\)/u,
  )
})

test('a profile asset still resolves npm scripts, node paths, workflows, and gate ids', () => {
  const profilePath = '.agents/skills/dispatcher-sessions/assets/profiles/agent-teams.patch.yml'
  const problems = orchestrationLintProblems({
    assets: [{
      path: profilePath,
      text: 'npm run ghost-script\nnode tools/ghost.mjs\n.github/workflows/ghost.yml\nnpm run gates -- nowhere\ngates:pr/ghost\n',
    }],
    profileAssets: [{ path: profilePath, text: '- id: agent-teams\n  config:\n    profiles:\n      p:\n        protocol: "ok"\n' }],
    yaml: { parseYaml: parseYamlSubset },
    catalogues: liveCatalogues(),
  }).problems.join('\n')
  assert.match(problems, /npm run ghost-script is not a declared package script/u)
  assert.match(problems, /node tools\/ghost\.mjs does not exist/u)
  assert.match(problems, /workflow ghost\.yml does not exist/u)
  assert.match(problems, /npm run gates -- nowhere names no declared aggregate/u)
})

test('the aggregation reports every rule at once', () => {
  const result = orchestrationLintProblems({
    assets: [{ path: 'a.md', text: 'npm run ghost\n' }],
    stageTemplate: '### 目标\n\nbody\n',
    catalogues: { packageScripts: {}, gateIds: [], aggregates: [], workflowNames: [], installedProfile: { status: 'mismatch', path: '/x' } },
  })
  assert.equal(result.problems.length, 5)
  assert.match(result.problems.join('\n'), /missing the required field "输入"/u)
  assert.match(result.problems.join('\n'), /npm run ghost is not a declared package script/u)
  assert.match(result.notes[0], /reported, not blocking/u)
})

test('the CLI prints a PASS for orchestration-lint on this tree', () => {
  const result = spawnSync(process.execPath, ['tools/check-invariants.mjs'], { cwd: root, encoding: 'utf8', timeout: 180_000 })
  assert.equal(result.error, undefined)
  assert.match(result.stdout, /^PASS orchestration-lint$/m)
  assert.doesNotMatch(result.stdout, /^FAIL orchestration-lint$/m)
})
