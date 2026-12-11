/**
 * Isolation boundaries the older suites reach only on the happy path: a sparse
 * patch that must not clear the other fields, a null commit in the bounded
 * view, a tampered index path that never reaches git, and a root that only
 * shares a prefix with the repository.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../../support/ts-hook.mjs'

const {
  captureWorkItemHead,
  markWorkItem,
  workItemView,
} = await import('../../../src/domains/isolation/work-item.ts')
const { resolveIsolationTarget } = await import('../../../src/domains/isolation/checkout.ts')

const NOW = new Date('2026-11-10T09:00:00.000Z')

const workItem = (overrides = {}) => ({
  version: 2,
  workItemId: 'work-item-1',
  topicId: 'topic-1',
  path: '/repo/.dsh-cowork/worktrees/work-item-1',
  branch: 'agent/work-item-1',
  baseCommit: 'a'.repeat(40),
  headCommit: 'b'.repeat(40),
  status: 'active',
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  ...overrides,
})

test('a sparse patch leaves the path and branch it omits', () => {
  const next = markWorkItem(workItem(), { status: 'merged' }, NOW)

  assert.equal(next.status, 'merged')
  assert.equal(next.path, '/repo/.dsh-cowork/worktrees/work-item-1')
  assert.equal(next.branch, 'agent/work-item-1')
})

test('a patch that names a path or branch applies it', () => {
  const next = markWorkItem(workItem(), { path: '/repo/other', branch: 'agent/other' }, NOW)

  assert.equal(next.path, '/repo/other')
  assert.equal(next.branch, 'agent/other')
})

test('an unknown patch field value is refused, not silently kept', () => {
  assert.throws(() => markWorkItem(workItem(), { path: '   ' }, NOW), /path must be a non-empty string/)
  assert.throws(() => markWorkItem(workItem(), { branch: '' }, NOW), /branch must be a non-empty string/)
})

test('a missing commit stays null in the bounded view', () => {
  const view = workItemView(workItem({ baseCommit: null, headCommit: null }))

  assert.equal(view.baseCommit, null)
  assert.equal(view.headCommit, null)
})

test('a checkout that resolves outside its root is refused before any git command', async () => {
  const repoPath = mkdtempSync(join(tmpdir(), 'dsh-cowork-iso-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-cowork-iso-out-'))
  try {
    const root = join(repoPath, '.dsh-cowork', 'workitems')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(outside, 'README.md'), 'outside')
    symlinkSync(outside, join(root, 'work-item-1'))
    const store = {
      async readIndexDocument() {
        return { version: 2, workItems: [workItem({ path: join(root, 'work-item-1') })] }
      },
      async mutateIndexDocument() {
        throw new Error('the guarded row must not be written')
      },
      async appendActivity() {
        throw new Error('the guarded row must not append activity')
      },
    }

    const result = await captureWorkItemHead({
      store,
      now: () => NOW,
      runGit: async () => {
        throw new Error('git must not run behind the path guard')
      },
    }, { repoPath, workItemId: 'work-item-1' })

    assert.equal(result.ok, false)
    assert.match(result.message, /resolves outside/)
  } finally {
    rmSync(repoPath, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a root that only shares a prefix with the repository is refused', () => {
  const parent = mkdtempSync(join(tmpdir(), 'dsh-cowork-iso-parent-'))
  const repoPath = join(parent, 'repo')
  try {
    const resolution = resolveIsolationTarget(repoPath, {
      id: 'work-item-1',
      rootRelative: '../repo-evil',
      branchPrefix: 'agent/',
    })

    assert.equal(resolution.ok, false)
    assert.match(resolution.message, /escapes the repository root/)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})
