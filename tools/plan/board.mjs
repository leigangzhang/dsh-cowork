/**
 * TaskStatus → five-column board mapping. Pure and exhaustive over the 13
 * protocol statuses; unknown statuses throw instead of guessing a column.
 * There is deliberately no reverse mapping.
 */
const BOARD_COLUMNS = Object.freeze({
  pending: 'Draft',
  replanning: 'Draft',
  ready: 'Ready',
  reserved: 'Inflight',
  dispatched: 'Inflight',
  running: 'Inflight',
  reported: 'Inflight',
  in_review: 'Inflight',
  merge_ready: 'Inflight',
  blocked: 'Inflight',
  suspect: 'Inflight',
  done: 'Finish',
  cancelled: 'Archived',
})

/**
 * Map one protocol TaskStatus to its board column.
 *
 * @param {string} status A TaskStatus value.
 * @returns {'Draft' | 'Ready' | 'Inflight' | 'Finish' | 'Archived'}
 */
export function boardColumn(status) {
  if (!Object.hasOwn(BOARD_COLUMNS, status)) {
    throw new Error(`unknown task status: ${String(status)}`)
  }
  return BOARD_COLUMNS[status]
}
