import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseShard, passingChecks, shardControls } from '../../scripts/evidence/negative-controls.mjs'

/**
 * The negative-control shard contract.
 *
 * The release recorder runs every control in one process; sharding exists so a
 * CI job can split the same set. The shards must be stable, disjoint, and cover
 * every control, because a control that no shard runs silently loses its proof.
 */

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

test('--shard parses a 1-based <index>/<count> selector', () => {
  assert.deepEqual(parseShard('1/3'), { index: 1, count: 3 })
  assert.deepEqual(parseShard('3/3'), { index: 3, count: 3 })
  assert.equal(parseShard(undefined), null)
  assert.throws(() => parseShard('0/3'), /1\.\.count/)
  assert.throws(() => parseShard('4/3'), /1\.\.count/)
  assert.throws(() => parseShard('1/0'), /1\.\.count/)
  assert.throws(() => parseShard('one/three'), /<index>\/<count>/)
  assert.throws(() => parseShard('1'), /<index>\/<count>/)
})

test('every shard splits the real control set into a disjoint, complete union', () => {
  const rows = passingChecks()
  const allIds = rows.map((row) => row.check.id)
  assert.ok(allIds.length > 0)
  for (const count of [2, 3, 5]) {
    const seen = []
    for (let index = 1; index <= count; index += 1) {
      const shard = shardControls(rows, { index, count })
      const ids = shard.map((row) => row.check.id)
      assert.deepEqual(ids, allIds.filter((id) => ids.includes(id)), `shard ${index}/${count} keeps the catalog order`)
      assert.deepEqual(shardControls(rows, { index, count }), shard, 'the same selector is stable')
      seen.push(...ids)
    }
    assert.equal(new Set(seen).size, seen.length, `shards 1..${count} must not overlap`)
    assert.deepEqual([...seen].sort(), [...allIds].sort(), `shards 1..${count} must cover every control`)
  }
})

test('round-robin sharding handles duplicate-free ids and a single shard', () => {
  const rows = ['c', 'a', 'b', 'e', 'd'].map((id) => ({ check: { id } }))
  assert.deepEqual(shardControls(rows, null), rows)
  assert.deepEqual(shardControls(rows, { index: 1, count: 1 }), rows)
  assert.deepEqual(shardControls(rows, { index: 1, count: 2 }).map((row) => row.check.id), ['c', 'a', 'e'])
  assert.deepEqual(shardControls(rows, { index: 2, count: 2 }).map((row) => row.check.id), ['b', 'd'])
})

test('--list still prints every control without running one', () => {
  const result = spawnSync(process.execPath, ['scripts/evidence/negative-controls.mjs', '--list'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.split('\n').filter(Boolean)
  assert.equal(lines.length, passingChecks().length)
  assert.ok(lines.every((line) => /^(mutation|fault|budget-fixture|none) /.test(line)))
})

test('an out-of-range shard exits non-zero before running a control', () => {
  const result = spawnSync(process.execPath, ['scripts/evidence/negative-controls.mjs', '--shard', '4/3'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /FAIL verify:negative: --shard must name shard/)
})
