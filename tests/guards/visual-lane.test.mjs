/**
 * The visual lane's contract test: it fails when the darwin screenshot channel
 * is no longer reachable from `heavy`/`record`, when the tolerance or snapshot
 * path drifts, when a baseline becomes tracked, or when the client surface
 * stops asking for the lane.
 *
 * The pixel cases are the synthetic counterexamples from
 * `visual-lane.mjs`, kept here so `npm test` exercises the tolerance rule on
 * every platform; `npm run check:self-test` runs the same cases as negative
 * controls that must go red.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_DIFF_PIXEL_RATIO,
  SNAPSHOT_TEMPLATE,
  pixelDiffRatio,
  syntheticFrame,
  visualLaneInputs,
  visualLaneProblems,
} from './visual-lane.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('the visual lane is wired into heavy and record for darwin', () => {
  assert.deepEqual(visualLaneProblems(visualLaneInputs(root)), [])
})

test('the lane keeps the 0.2% tolerance and the per-spec darwin template', () => {
  const input = visualLaneInputs(root)
  assert.match(input.configText, new RegExp(`maxDiffPixelRatio:\\s*${String(MAX_DIFF_PIXEL_RATIO)}`, 'u'))
  assert.ok(input.configText.includes(SNAPSHOT_TEMPLATE))
  assert.ok(SNAPSHOT_TEMPLATE.includes('__screenshots__'))
})

test('a synthetic one-pixel offset is above the lane diff ratio', () => {
  const base = syntheticFrame(160, 100)
  const shifted = syntheticFrame(160, 100, 1)
  assert.ok(pixelDiffRatio(base, shifted, 160) > MAX_DIFF_PIXEL_RATIO)
})

test('identical frames stay below the lane diff ratio', () => {
  const base = syntheticFrame(160, 100)
  const copy = syntheticFrame(160, 100)
  assert.equal(pixelDiffRatio(base, copy, 160), 0)
})
