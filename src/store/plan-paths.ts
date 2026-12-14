/**
 * Path-segment guard for the plan store's on-disk layout.
 *
 * Document ids, comment ids and attachment ids become directory or file names
 * under `.dsh-cowork/`. Accepting a separator, a leading dot or `..` would let a
 * caller escape the store directory, so every segment is validated before it is
 * joined onto a path. The ids stay bounded so one bad length cannot create an
 * unreadable path.
 */

/** Longest accepted id segment (UTF-16 code units). */
const MAX_PATH_SEGMENT_CHARS = 200

/** A safe file or directory name: ASCII letters/digits first, then `.`, `_`, `-`. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Whether a value is a single safe path segment (no separator, no `..`, bounded). */
export function isSafePathSegment(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_PATH_SEGMENT_CHARS
    && SAFE_SEGMENT.test(value)
    && !value.includes('..')
}
