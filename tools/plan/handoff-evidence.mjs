/** Read one pinned gate ledger from the current Task checkout for a read-only preview. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { gitBytes, sha256 } from '../../scripts/lib/identity.mjs'
import { gitEnvironment } from '../../scripts/lib/file-walk.mjs'
import { GATES } from '../gates/graph.mjs'
import { collectIdentity, LEDGER_HOME, ledgerStructureProblems } from '../gates/ledger.mjs'
import { matchTargetTask, parseBranch } from './check.mjs'
import { decodeSnapshotBytes } from './decode.mjs'
import { isUtcTimestamp } from './format.mjs'
import { parseHandoff, validateHandoff } from './handoff.mjs'

const MAX_LEDGER_BYTES = 4 * 1024 * 1024
const RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/u
const DIGEST = /^[a-f0-9]{64}$/u

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message)
}

function regularFile(root, path) {
  const file = join(root, path)
  const stats = lstatSync(file)
  requireEvidence(stats.isFile() && realpathSync(file) === file, '请提供仓库内的普通文件')
  return stats
}

function readLedger(root, runId, digest) {
  requireEvidence(RUN_ID.test(runId) && DIGEST.test(digest), '请提供运行编号和已记录的 SHA-256')
  const path = [...LEDGER_HOME, runId + '.json'].join('/')
  requireEvidence(regularFile(root, path).size <= MAX_LEDGER_BYTES, '账本过大')
  const bytes = readFileSync(join(root, path))
  requireEvidence(sha256(bytes) === digest, '账本摘要不符')
  const decoded = decodeSnapshotBytes(bytes)
  const ledger = decoded.value
  requireEvidence(decoded.ok && ledgerStructureProblems(ledger).length === 0 &&
    ledger.formatVersion === 1 && ledger.runId === runId && !ledger.abortReason &&
    ['passed', 'failed'].includes(ledger.summary?.verdict) && isUtcTimestamp(ledger.summary.finishedAt),
    '请提供已完成的 v1 账本')
  return { path, ledger }
}

function checkTaskBranch(root, value) {
  const branch = gitBytes(root, ['symbolic-ref', '--short', 'HEAD']).toString().trim()
  const target = parseBranch(branch)
  const { candidates } = matchTargetTask([], value.planId, branch)
  requireEvidence(target?.kind === 'task' && target.key === value.planId && candidates.includes(value.taskId) &&
    (!value.git || value.git.branch === branch), '交接目标与当前 Task 分支不符')
}

function checkCheckout(root, value, identity) {
  checkTaskBranch(root, value)
  const current = collectIdentity(root, value.base)
  requireEvidence(current.headSha === value.head && current.baseSha === value.base, '交接提交与当前仓库不符')
  requireEvidence(identity?.headSha === current.headSha && identity.baseSha === current.baseSha &&
    identity.diffSha256 === current.diffSha256, '账本与当前提交不符')
  requireEvidence(Array.isArray(identity.porcelain) && identity.porcelain.length === 0 &&
    current.porcelain.length === 0, '请提供干净工作区的账本')
  return current
}

function checkGateStatus(gate, state) {
  const record = gate.command
  requireEvidence(record && gate.state === state && Number.isSafeInteger(gate.exitCode) &&
    gate.signal === null && record.signal === null && record.exitCode === gate.exitCode,
    '检查结果不完整或已中断')
}

function checkGateTiming(gate) {
  const record = gate.command
  requireEvidence(isUtcTimestamp(gate.startedAt) && isUtcTimestamp(gate.finishedAt) &&
    record.startedAt === gate.startedAt && record.finishedAt === gate.finishedAt,
    '检查时间不符')
}

function gateProof(ledger, gate, path, target, current, digest) {
  const spec = GATES.find((item) => item.id === gate.id)
  const record = gate.command
  const state = gate.exitCode === 0 ? 'passed' : 'failed'
  checkGateStatus(gate, state)
  checkGateTiming(gate)
  const completed = ledger.summary[state]
  requireEvidence(Array.isArray(completed) && completed.includes(gate.id), '账本摘要不符')
  const args = spec.args.map((arg) => arg === '{base}' ? current.baseSha : arg)
  const command = [spec.command, ...args].join(' ')
  const env = Object.entries(spec.env).map(([key, value]) => key + '=' + value)
  requireEvidence(record.command === [...env, command].join(' '), '检查命令与登记不符')
  return {
    ...target, head: current.headSha, base: current.baseSha, command: command.split(' -- ')[0],
    evidence: path, state, exitCode: gate.exitCode, signal: null, porcelain: current.porcelain,
    sha256: digest, checkedSha256: digest, diffSha256: ledger.identity.diffSha256,
    checkedDiffSha256: current.diffSha256,
  }
}

/** Validate a draft against the selected ledger. Never execute a command from the draft. */
export function verifyHandoff(root, input, target, runId, digest) {
  const parsed = parseHandoff(input, target)
  if (!parsed.ok) return parsed
  const { value } = parsed
  requireEvidence(value.head && value.base && value.verification.every((row) => row.exitCode !== null),
    '账本预览仅接受已执行的检查')
  const env = gitEnvironment()
  requireEvidence(Object.keys(process.env).every((key) => Object.hasOwn(env, key)), '请移除外部 Git 仓库选择变量')
  root = realpathSync(root)
  requireEvidence(realpathSync(gitBytes(root, ['rev-parse', '--show-toplevel']).toString().trim()) === root,
    '请从 Task 仓库根目录运行')
  const { path, ledger } = readLedger(root, runId, digest)
  const current = checkCheckout(root, value, ledger.identity)
  const visiblePaths = new Set([path])
  for (const file of [...(value.artifacts ?? []), ...(value.evidencePaths ?? [])]) {
    if (file === path) continue
    regularFile(root, file)
    const tracked = gitBytes(root, ['--literal-pathspecs', 'ls-files', '-z', '--', file])
    if (tracked.equals(Buffer.from(file + '\0'))) visiblePaths.add(file)
  }
  const evidence = value.verification.map((row) => {
    const matches = ledger.gates.filter((gate) => {
      const spec = GATES.find((item) => item.id === gate.id)
      return spec?.args[0] === 'run' && row.command === 'npm run ' + spec.args[1]
    })
    requireEvidence(matches.length === 1, '请提供唯一匹配的账本检查')
    return gateProof(ledger, matches[0], path, target, current, digest)
  })
  return validateHandoff(value, { identity: target, visiblePaths, evidence })
}
