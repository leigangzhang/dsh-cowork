/**
 * 写集合比较。路径是仓库内显式相对路径；以 `/` 结尾表示目录，目录覆盖其下所有路径。
 * 不支持 glob：含 `*`、`?`、`[` 的路径由计划校验拒绝。
 */
import type { RepoPath } from '../../protocol/index.js'

function normalize(path: RepoPath): string {
  let p = path.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/')
  if (p.startsWith('/')) p = p.slice(1)
  return p
}

/** 两条路径是否指向重叠的范围：相同，或一方是另一方所在的目录。 */
export function pathOverlaps(a: RepoPath, b: RepoPath): boolean {
  const left = normalize(a)
  const right = normalize(b)
  if (left === right) return true
  const leftDir = left.endsWith('/') ? left : `${left}/`
  const rightDir = right.endsWith('/') ? right : `${right}/`
  if (leftDir === rightDir) return true
  return (left.endsWith('/') && right.startsWith(left)) || (right.endsWith('/') && left.startsWith(right))
}

/** 两个写集合是否相交。任一为空（只读）时不相交。 */
export function scopesOverlap(a: readonly RepoPath[], b: readonly RepoPath[]): boolean {
  return a.some((left) => b.some((right) => pathOverlaps(left, right)))
}

export function hasGlob(path: RepoPath): boolean {
  return /[*?[\]]/.test(path)
}

/** path 是否落在写集合 scope 内：与某一项相同，或在某个目录项（以 `/` 结尾）之下。 */
export function pathWithin(path: RepoPath, scope: readonly RepoPath[]): boolean {
  const p = normalize(path)
  return scope.some((entry) => {
    const s = normalize(entry)
    return p === s || (s.endsWith('/') && p.startsWith(s))
  })
}
