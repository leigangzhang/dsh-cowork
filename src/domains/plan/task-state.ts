/** 任务状态转换的判定；转换表本身是协议（src/protocol/task-state.ts）。 */
import { TASK_TRANSITIONS, type TaskStatus } from '../../protocol/index.js'
import { IllegalTransitionError } from './errors.js'

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to)
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to)
}
