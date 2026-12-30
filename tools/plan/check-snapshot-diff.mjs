import { describeValue, memberPath } from './format.mjs'
import { compareCodePoints } from './snapshot.mjs'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unionKeys(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(compareCodePoints)
}

function missingValue(object, key) {
  return Object.hasOwn(object, key) ? describeValue(object[key]) : '缺失'
}

function diffObject(base, head, path, skip, diffs) {
  for (const key of unionKeys(base, head)) {
    const childPath = memberPath(path, key)
    if (!Object.hasOwn(base, key) || !Object.hasOwn(head, key)) {
      diffs.push({ path: childPath, base: missingValue(base, key), head: missingValue(head, key) })
      continue
    }
    diffValue(base[key], head[key], childPath, skip, diffs)
  }
}

function diffExtraItems(items, start, side, path, diffs) {
  for (let index = start; index < items.length; index += 1) {
    const present = describeValue(items[index])
    diffs.push({
      path: `${path}[${index}]`,
      base: side === 'base' ? present : '缺失',
      head: side === 'head' ? present : '缺失',
    })
  }
}

function diffArray(base, head, path, skip, diffs) {
  if (base.length !== head.length) {
    diffs.push({ path: `${path}.length`, base: String(base.length), head: String(head.length) })
  }
  const shared = Math.min(base.length, head.length)
  for (let index = 0; index < shared; index += 1) {
    diffValue(base[index], head[index], `${path}[${index}]`, skip, diffs)
  }
  diffExtraItems(base, shared, 'base', path, diffs)
  diffExtraItems(head, shared, 'head', path, diffs)
}

function diffValue(base, head, path, skip, diffs) {
  if (skip.has(path)) return
  if (isPlainObject(base) && isPlainObject(head)) {
    diffObject(base, head, path, skip, diffs)
    return
  }
  if (Array.isArray(base) && Array.isArray(head)) {
    diffArray(base, head, path, skip, diffs)
    return
  }
  if (base !== head) diffs.push({ path, base: describeValue(base), head: describeValue(head) })
}

function targetFinishPaths(base, head, targetKey) {
  const paths = new Set()
  for (const snapshot of [base, head]) {
    if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tasks)) continue
    const index = snapshot.tasks.findIndex((task) => isPlainObject(task) && task.key === targetKey)
    if (index >= 0) paths.add(`$.tasks[${index}].finish`)
  }
  return paths
}

/**
 * Parsed-content differences between two snapshots, ignoring only the target
 * Task's `finish`. Object key order is ignored; Task order is compared.
 */
export function snapshotDifferences(base, head, targetTaskKey) {
  const diffs = []
  diffValue(base, head, '$', targetFinishPaths(base, head, targetTaskKey), diffs)
  return diffs
}
