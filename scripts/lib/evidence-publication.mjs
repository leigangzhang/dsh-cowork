import { existsSync, mkdirSync, mkdtempSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { GRAPH } from '../../tools/gates/modes.mjs'
import {
  assertRunId, buildDirectory, checkDeadline, durableWrite, evidenceFiles, evidenceSnapshot, EVIDENCE_PATH, sameArtifact, MAX_EVIDENCE_BYTES, readRegular, syncDirectory, withBuildLock,
} from './build-record.mjs'
import { binaryDiffSha, gitBaseSha, gitBytes, gitHeadSha, sha256 } from './identity.mjs'

export const BASE_EQUALS_HEAD_SKIP_REASON = 'no change scope (base equals HEAD)'

function validFloorReuse(gate, source, ledger) {
  return source.runId === ledger.runId && source.headSha === ledger.identity.headSha
    && source.gateId === gate.id.slice(0, -'-floor'.length)
    && ledger.gates.some(item => item.id === source.gateId && item.state === 'passed')
}

function validReuse(gate, row, ledger) {
  const source = row.reusedFrom
  if (!source || !source.runId || !source.headSha) return false
  if (gate.hostRole === 'floor') return validFloorReuse(gate, source, ledger)
  return gate.reuse === 'inputs' && source.gateId === gate.id
    && source.runId !== ledger.runId && typeof row.reuseKey === 'string' && row.reuseKey.length > 0
}

function validBaseSkip(gate, row, ledger) {
  return gate.base === 'required' && ledger.identity.baseSha === ledger.identity.headSha
    && row.skipReason === BASE_EQUALS_HEAD_SKIP_REASON && row.exitCode === null
}

function acceptedGate(gate, row, ledger) {
  if (row.signal != null) return false
  if (row.state === 'skipped') return validBaseSkip(gate, row, ledger)
  if (row.state === 'failed') return gate.allowFailure
  if (row.exitCode !== 0) return false
  if (row.state === 'reused') return validReuse(gate, row, ledger)
  return row.state === 'passed' && row.reusedFrom == null
}

function assertLedgerDiff(cwd, identity) {
  const { baseSha, headSha, diffSha256 } = identity
  const commit = /^[a-f0-9]{40}$/u
  if (!commit.test(baseSha) || !commit.test(headSha) || binaryDiffSha(cwd, baseSha, headSha) !== diffSha256) {
    throw new Error('record ledger diff mismatch')
  }
}

export function assertRecordLedger(cwd, ledger) {
  const ids = GRAPH.modes.record
  if (ledger.formatVersion !== 1 || ledger.mode !== 'record' || ledger.summary?.verdict !== 'passed' || ledger.abortReason
      || !ledger.identity?.headSha || !ledger.identity.diffSha256 || ledger.identity.porcelain?.length !== 0
      || !Array.isArray(ledger.gates) || ledger.gates.length !== ids.length) {
    throw new Error('evidence needs a complete record ledger')
  }
  assertLedgerDiff(cwd, ledger.identity)
  const declarations = new Map(GRAPH.gates.map(gate => [gate.id, gate]))
  for (const [index, id] of ids.entries()) {
    const row = ledger.gates[index]
    if (row?.id !== id || !acceptedGate(declarations.get(id), row, ledger)) {
      throw new Error(`record cannot publish: invalid gate ${id}`)
    }
  }
}

export function assertPublicationSources(ledger, report) {
  if (ledger.runId !== report.runId || ledger.identity.headSha !== report.headSha) throw new Error('record evidence identity mismatch')
  const rows = new Map(ledger.gates.map(row => [row.id, row]))
  for (const item of [...report.buildChecks, ...report.commands]) checkSource(rows.get(item.gateId), item)
}

function checkSource(row, item) {
  if (!row || !isDeepStrictEqual(row.reusedFrom ?? null, item.reusedFrom ?? null)) {
    throw new Error(`record cannot publish: invalid source ${item.gateId}`)
  }
  if (item.artifact && !sameArtifact(row.buildIdentity, item.artifact)) {
    throw new Error(`record cannot publish: invalid build ${item.gateId}`)
  }
}

export function ledgerBytes(ledger) {
  return Buffer.from(JSON.stringify(ledger, null, 2) + '\n')
}

function assertPersistedLedger(path, ledger) {
  const bytes = ledgerBytes(ledger)
  if (!readRegular(path, MAX_EVIDENCE_BYTES).equals(bytes)) throw new Error('record ledger changed')
  return sha256(bytes)
}

export function readCompletedLedger(cwd, runId, expected) {
  const path = join(buildDirectory(cwd, ['gates']), assertRunId(runId) + '.json')
  const ledger = expected ?? JSON.parse(readRegular(path, MAX_EVIDENCE_BYTES))
  if (ledger.runId !== runId || ledger.identity?.headSha !== gitHeadSha(cwd)
      || ledger.summary?.verdict !== 'passed' || !ledger.gates?.length) {
    throw new Error('evidence:compose needs a completed record run')
  }
  assertRecordLedger(cwd, ledger)
  assertPersistedLedger(path, ledger)
  return ledger
}

function checkTarget(cwd, expected) {
  if (!isDeepStrictEqual(evidenceSnapshot(cwd), expected)) throw new Error('evidence target changed')
}

function assertGeneratedIdentity(cwd, ledger, report) {
  const compose = ledger.gates.find(row => row.id === 'evidence-compose')
  const time = Date.parse(report.generatedAt)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== report.generatedAt
      || !(Date.parse(compose.startedAt) <= time && time <= Date.parse(compose.finishedAt))
      || report.baseSha !== gitBaseSha(cwd)) {
    throw new Error('record evidence generation identity mismatch')
  }
}

/** The caller owns build.lock. Only the last rename changes the public file. */
export async function publishEvidence({ cwd, staged, previous, ledger, ledgerPath, persist, recheck, signal, committed }) {
  const { files, bytes, report, receipt } = staged
  assertRecordLedger(cwd, ledger)
  assertPublicationSources(ledger, report)
  if (!ledger.publication) assertGeneratedIdentity(cwd, ledger, report)
  checkTarget(cwd, previous)
  if (existsSync(files.candidate)) throw new Error('evidence publication already attempted')
  mkdirSync(dirname(files.target), { recursive: true })
  durableWrite(files.candidate, bytes)
  ledger.publication = { ...ledger.publication, sha256: receipt.sha256, previous }
  persist(ledger)
  const ledgerSha256 = assertPersistedLedger(ledgerPath, ledger)
  // Give Node a turn to deliver cancellation received while syncing the ledger.
  await setImmediate()
  checkDeadline(Infinity, signal)
  recheck()
  checkTarget(cwd, previous)
  assertPersistedLedger(ledgerPath, ledger)
  if (!readRegular(files.candidate, MAX_EVIDENCE_BYTES).equals(bytes)) throw new Error('evidence candidate changed')
  checkDeadline(Infinity, signal)
  renameSync(files.candidate, files.target)
  committed()
  syncDirectory(dirname(files.target))
  syncDirectory(dirname(files.candidate))
  durableWrite(files.receipt, JSON.stringify({ ...receipt, committed: true, ledgerSha256 }) + '\n')
}

const HISTORY_REF = 'refs/remotes/origin/main'

function evidenceBlob(cwd, commit) {
  const entry = gitBytes(cwd, ['ls-tree', '-z', commit, '--', EVIDENCE_PATH]).toString('utf8')
  if (!entry) return null
  const match = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)\0$/u.exec(entry)
  if (!match || match[2] !== EVIDENCE_PATH) throw new Error('invalid historical evidence file')
  const bytes = gitBytes(cwd, ['cat-file', 'blob', match[1]])
  return { blob: match[1], bytes }
}

function historyRevision(cwd) {
  try {
    return gitBytes(cwd, ['rev-parse', '--verify', HISTORY_REF + '^{commit}']).toString().trim()
  } catch (error) {
    throw new Error('historical evidence needs a trusted local origin/main reference', { cause: error })
  }
}

function historySource(cwd, headSha, previous) {
  const original = evidenceBlob(cwd, headSha)
  if ((original ? sha256(original.bytes) : null) !== (previous?.sha256 ?? null)) {
    throw new Error('historical evidence target differs from HEAD')
  }
  const revision = historyRevision(cwd)
  const ancestors = gitBytes(cwd, ['rev-list', '--parents', '-n', '1', revision]).toString().trim()
  const diff = gitBytes(cwd, ['diff-tree', '--no-commit-id', '-r', '--name-only', '-z', '--no-renames', headSha, revision])
  if (ancestors !== revision + ' ' + headSha || !diff.equals(Buffer.from(EVIDENCE_PATH + '\0'))) {
    throw new Error('historical evidence needs a unique evidence-only child commit')
  }
  const blob = evidenceBlob(cwd, revision)
  if (!blob) throw new Error('missing historical evidence blob')
  return { ...blob, revision }
}

function legacyReceipt(files, runId) {
  if (existsSync(files.stage) || existsSync(files.candidate) || !existsSync(files.receipt)) {
    throw new Error('missing or conflicting historical evidence')
  }
  const raw = readRegular(files.receipt, 65_536)
  const receipt = JSON.parse(raw)
  const canonical = JSON.stringify({ runId, sha256: receipt.sha256 }) + '\n'
  if (!raw.equals(Buffer.from(canonical)) || !/^[a-f0-9]{64}$/u.test(receipt.sha256)) {
    throw new Error('invalid historical evidence receipt')
  }
  return { receipt, receiptSha256: sha256(raw) }
}

function legacySource(cwd, ledger, previous) {
  const files = evidenceFiles(cwd, ledger.runId)
  const { receipt, receiptSha256 } = legacyReceipt(files, ledger.runId)
  const published = previous?.sha256 === receipt.sha256
  const source = published
    ? { bytes: readRegular(files.target, MAX_EVIDENCE_BYTES) }
    : historySource(cwd, ledger.identity.headSha, previous)
  if (sha256(source.bytes) !== receipt.sha256) throw new Error('historical evidence digest mismatch')
  const report = JSON.parse(source.bytes)
  if (report.formatVersion !== 2 || !source.bytes.equals(Buffer.from(JSON.stringify(report, null, 2) + '\n'))) {
    throw new Error('invalid historical evidence report')
  }
  const history = { receiptSha256, revision: source.revision, blob: source.blob }
  return { files, bytes: source.bytes, report, receipt, history, published }
}

function assertCommittedSource(receipt, ledger, ledgerSha256, previous) {
  if (receipt.committed !== true || receipt.ledgerSha256 !== ledgerSha256
      || (previous?.sha256 ?? null) !== (ledger.publication.previous?.sha256 ?? null)) {
    throw new Error('record was not committed or the original evidence changed')
  }
}

async function regenerate({ cwd, staged, ledger, ledgerSha256, previous, recheck }) {
  if (!staged.history) assertCommittedSource(staged.receipt, ledger, ledgerSha256, previous)
  const dir = mkdtempSync(join(dirname(staged.files.stage), 'replay-'))
  const files = { ...staged.files, candidate: join(dir, 'candidate.json'), receipt: join(dir, 'receipt.json') }
  const attempt = { ...ledger, publication: { originalLedgerSha256: ledgerSha256, history: staged.history } }
  const ledgerPath = join(dir, 'ledger.json')
  let committed = false
  try {
    await publishEvidence({
      cwd, previous, staged: { ...staged, files }, ledger: attempt, ledgerPath, recheck,
      persist: value => durableWrite(ledgerPath, ledgerBytes(value)),
      committed: () => { committed = true },
    })
  } catch (error) {
    if (committed) throw new Error(`COMMITTED ${ledger.runId}: ${error.message}`, { cause: error })
    durableWrite(join(dir, 'failure.json'), JSON.stringify({ runId: ledger.runId, error: error.message }) + '\n')
    throw error
  }
}

function boundSource(ledger, ledgerSha256, previous, verify) {
  const published = previous?.sha256 === ledger.publication.sha256
  const staged = verify(published)
  if (staged.receipt.sha256 !== ledger.publication.sha256
      || (staged.receipt.committed && staged.receipt.ledgerSha256 !== ledgerSha256)) {
    throw new Error('record publication binding mismatch')
  }
  return { ...staged, published }
}

export async function replayEvidence({ cwd, ledgerPath, ledger, verify, output, log }) {
  return withBuildLock(cwd, async () => {
    assertRecordLedger(cwd, ledger)
    const ledgerSha256 = assertPersistedLedger(ledgerPath, ledger)
    const previous = evidenceSnapshot(cwd)
    const load = () => {
      if (ledger.publication) return boundSource(ledger, ledgerSha256, previous, verify)
      const source = legacySource(cwd, ledger, previous)
      return verify(source.published, source)
    }
    const staged = load()
    assertPublicationSources(ledger, staged.report)
    if (output) {
      output(staged.bytes)
    } else if (staged.published) {
      log(`VERIFIED ${staged.files.target}`)
    } else {
      await regenerate({
        cwd, staged, ledger, ledgerSha256, previous,
        recheck: () => {
          assertPersistedLedger(ledgerPath, ledger)
          const current = load()
          if (!current.bytes.equals(staged.bytes) || !isDeepStrictEqual(current.history, staged.history)) {
            throw new Error('staged evidence changed')
          }
        },
      })
      log(`RECORDED ${staged.files.target}`)
    }
    return staged.report
  })
}
