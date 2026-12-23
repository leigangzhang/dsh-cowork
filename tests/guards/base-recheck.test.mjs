import test from 'node:test'
import assert from 'node:assert/strict'

import { formatBaseRecheckLog, parseBaseRecheckOptions, relabelOpenPulls } from '../../scripts/ci/base-recheck.mjs'

const pulls = [
  { number: 12, draft: false },
  { number: 13, draft: true },
  { number: 14, draft: false },
]

const LABEL_PATHS = new Set([
  '/repos/owner/repo/issues/12/labels',
  '/repos/owner/repo/issues/14/labels',
])

function parseRequestBody(init) {
  if (init.body === undefined) return undefined
  return JSON.parse(init.body)
}

function requestRecord(url, init = {}) {
  const parsed = new URL(url)
  return {
    method: init.method ?? 'GET',
    path: `${parsed.pathname}${parsed.search}`,
    pathname: parsed.pathname,
    body: parseRequestBody(init),
  }
}

function overrideResponse(status) {
  return { ok: status < 400, status, text: async () => 'failed' }
}

function deleteResponse(missingLabel) {
  if (missingLabel) return { ok: false, status: 404, text: async () => 'not found' }
  return { ok: true, status: 204, json: async () => { throw new Error('204 has no body') } }
}

function labelResponse(record, body) {
  if (record.method !== 'POST' || !LABEL_PATHS.has(record.pathname)) return null
  return { ok: true, status: 200, json: async () => ({ labels: body.labels }) }
}

function pullPageResponse(record, page) {
  if (record.method !== 'GET') return null
  if (record.pathname !== '/repos/owner/repo/pulls') return null
  return { ok: true, status: 200, json: async () => page }
}

function specialResponse(record, state) {
  if (record.method === 'DELETE') return deleteResponse(state.missingLabel)
  return labelResponse(record, record.body)
}

function responseFor(record, state) {
  const override = state.statusOverrides[`${record.method} ${record.path}`]
  if (override !== undefined) return overrideResponse(override)
  const special = specialResponse(record, state)
  if (special !== null) return special
  const pullsResponse = pullPageResponse(record, state.page)
  if (pullsResponse !== null) return pullsResponse
  return { ok: false, status: 404, text: async () => 'unexpected request' }
}

function fakeFetch({ pulls: page = pulls, missingLabel = false, statusOverrides = {} } = {}) {
  const requests = []
  const state = { page, missingLabel, statusOverrides }
  const fetchImpl = async (url, init = {}) => {
    const record = requestRecord(url, init)
    requests.push({ method: record.method, path: record.path, body: record.body })
    return responseFor(record, state)
  }
  return { fetchImpl, requests }
}

test('every open non-draft PR gets the label removed and re-added, in that order', async () => {
  const { fetchImpl, requests } = fakeFetch()
  const outcome = await relabelOpenPulls({
    token: 'pat',
    repository: 'owner/repo',
    apiUrl: 'https://api.example',
    label: 'recheck',
    fetchImpl,
  })
  assert.equal(outcome.label, 'recheck')
  assert.deepEqual(outcome.relabeled, [12, 14])
  assert.deepEqual(outcome.skippedDrafts, [13])
  assert.deepEqual(outcome.pulls.map((entry) => [entry.number, entry.action]), [
    [12, 'relabeled'],
    [13, 'skipped-draft'],
    [14, 'relabeled'],
  ])
  assert.deepEqual(outcome.failures, [])
  assert.deepEqual(requests.map((request) => `${request.method} ${request.path}`), [
    'GET /repos/owner/repo/pulls?state=open&per_page=100&page=1',
    'DELETE /repos/owner/repo/issues/12/labels/recheck',
    'POST /repos/owner/repo/issues/12/labels',
    'DELETE /repos/owner/repo/issues/14/labels/recheck',
    'POST /repos/owner/repo/issues/14/labels',
  ])
  assert.deepEqual(requests[2].body, { labels: ['recheck'] })
  assert.deepEqual(requests[4].body, { labels: ['recheck'] })
})

test('a missing label (404 on delete) still re-adds it, and a draft is never touched', async () => {
  const { fetchImpl, requests } = fakeFetch({ missingLabel: true, pulls: [{ number: 12, draft: false }, { number: 13, draft: true }] })
  const outcome = await relabelOpenPulls({
    token: 'pat',
    repository: 'owner/repo',
    apiUrl: 'https://api.example',
    label: 'recheck',
    fetchImpl,
  })
  assert.deepEqual(outcome.relabeled, [12])
  assert.ok(requests.some((request) => request.method === 'POST' && request.path.endsWith('/issues/12/labels')))
  assert.ok(!requests.some((request) => request.path.includes('/issues/13/')))
})

test('a delete or add failure surfaces instead of leaving a half-relabeled PR silent', async () => {
  const failedDelete = fakeFetch({ statusOverrides: { 'DELETE /repos/owner/repo/issues/12/labels/recheck': 500 } })
  await assert.rejects(
    relabelOpenPulls({
      token: 'pat',
      repository: 'owner/repo',
      apiUrl: 'https://api.example',
      label: 'recheck',
      fetchImpl: failedDelete.fetchImpl,
    }),
    (error) => {
      assert.match(error.message, /DELETE \/repos\/owner\/repo\/issues\/12\/labels\/recheck failed \(500\)/)
      const failed = error.outcome.pulls.find((entry) => entry.action === 'failed')
      assert.equal(failed.number, 12)
      assert.match(failed.reason, /failed \(500\)/)
      return true
    },
  )
  const failedAdd = fakeFetch({ statusOverrides: { 'POST /repos/owner/repo/issues/12/labels': 403 } })
  await assert.rejects(
    relabelOpenPulls({
      token: 'pat',
      repository: 'owner/repo',
      apiUrl: 'https://api.example',
      label: 'recheck',
      fetchImpl: failedAdd.fetchImpl,
    }),
    /POST \/repos\/owner\/repo\/issues\/12\/labels failed \(403\)/,
  )
})

test('the CLI requires --label instead of guessing one', () => {
  assert.deepEqual(parseBaseRecheckOptions(['--label', 'recheck']), { label: 'recheck' })
  assert.throws(() => parseBaseRecheckOptions([]), /missing required --label/)
  assert.throws(() => parseBaseRecheckOptions(['--label', '  ']), /missing required --label/)
})

test('base-recheck logs counts and only the first five PRs while the summary keeps the full list', () => {
  const pulls = Array.from({ length: 7 }, (_, index) => ({
    number: 20 + index,
    title: `PR ${String(index + 1)}`,
    action: index === 1 ? 'skipped-draft' : 'relabeled',
    reason: index === 1 ? 'draft PR skipped' : 'label removed, label re-added',
  }))
  const line = formatBaseRecheckLog({
    label: 'recheck',
    relabeled: [20, 22, 23, 24, 25, 26],
    skippedDrafts: [21],
    pulls,
  })
  assert.match(line, /relabeled 6; skipped 1 draft\(s\); total 7 PR\(s\)/)
  assert.match(line, /#20 PR 1 relabeled/)
  assert.match(line, /#24 PR 5 relabeled/)
  assert.match(line, /; 2 more$/)
  assert.ok(!line.includes('#25'), 'the log must not list every PR')
  assert.ok(!line.includes('{'), 'the log must not print the raw JSON object')
})
