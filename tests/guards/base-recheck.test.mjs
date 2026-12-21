import test from 'node:test'
import assert from 'node:assert/strict'

import { parseBaseRecheckOptions, relabelOpenPulls } from '../../scripts/ci/base-recheck.mjs'

const pulls = [
  { number: 12, draft: false },
  { number: 13, draft: true },
  { number: 14, draft: false },
]

function fakeFetch({ pulls: page = pulls, missingLabel = false, statusOverrides = {} } = {}) {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const body = init.body === undefined ? undefined : JSON.parse(init.body)
    requests.push({ method, path: `${parsed.pathname}${parsed.search}`, body })
    const override = statusOverrides[`${method} ${parsed.pathname}`]
    if (override !== undefined) {
      return { ok: override < 400, status: override, text: async () => 'failed' }
    }
    if (method === 'GET' && parsed.pathname === '/repos/owner/repo/pulls') {
      return { ok: true, status: 200, json: async () => page }
    }
    if (method === 'DELETE') {
      if (missingLabel) return { ok: false, status: 404, text: async () => 'not found' }
      return { ok: true, status: 204, json: async () => { throw new Error('204 has no body') } }
    }
    if (method === 'POST' && parsed.pathname === '/repos/owner/repo/issues/12/labels') {
      return { ok: true, status: 200, json: async () => ({ labels: body.labels }) }
    }
    if (method === 'POST' && parsed.pathname === '/repos/owner/repo/issues/14/labels') {
      return { ok: true, status: 200, json: async () => ({ labels: body.labels }) }
    }
    return { ok: false, status: 404, text: async () => 'unexpected request' }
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
  assert.deepEqual(outcome, { label: 'recheck', relabeled: [12, 14], skippedDrafts: [13] })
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
    /DELETE \/repos\/owner\/repo\/issues\/12\/labels\/recheck failed \(500\)/,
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
