/**
 * The v2 normalizer's fallbacks and the review finding bounds: a null topic is
 * left for the validator instead of crashing the normalizer, a legacy blocked
 * topic restores the status it resumes from, and line 1 is a valid finding
 * position.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const {
  normalizeProjectIndexV2,
  reviewRecordProblems,
} = await import('../../src/store/schema.ts')

const CREATED_AT = '2026-11-05T03:04:05.006Z'

const document = (topics) => ({
  version: 2,
  projectId: 'project-1',
  masterSessionId: 'session-master',
  createdAt: CREATED_AT,
  topics,
  workItems: [],
})

test('a topic entry that is not a record is left for the validator, not spread', () => {
  assert.doesNotThrow(() => normalizeProjectIndexV2(document([null])))
  assert.doesNotThrow(() => normalizeProjectIndexV2(document(['nope'])))
})

test('a legacy blocked topic restores the status it was blocked from', () => {
  const normalized = normalizeProjectIndexV2(document([{
    topicId: 'session-a',
    title: 'wire the store',
    status: 'active',
    blocked: true,
    blockedReason: undefined,
    blockedFromStatus: undefined,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    lastActiveAt: CREATED_AT,
  }]))

  assert.equal(normalized.topics[0].blockedFromStatus, 'active')
})

test('a finding on line 1 is a valid position', () => {
  const problems = reviewRecordProblems({
    version: 1,
    threadId: 'session-a',
    reviewerSessionId: 'session-reviewer',
    verdict: 'needs_revision',
    summary: 'one fix before merge',
    findings: [{
      id: 'F1',
      severity: 'high',
      problem: 'the merge gate can be skipped',
      requiredFix: 'route the merge through checkMergeGate',
      file: 'src/app/tools.ts',
      line: 1,
    }],
    verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
    createdAt: CREATED_AT,
  })

  assert.deepEqual(problems, [])
})
