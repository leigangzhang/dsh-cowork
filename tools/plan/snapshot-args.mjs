/**
 * Parse `snapshot <KEY> [--write] [--json]`.
 *
 * The command writes only when --write is explicit; preview is the default.
 */
import { boundedQuote, PLAN_KEY_PATTERN, planKeyProblem } from './format.mjs'

export function parseSnapshotArgs(rest) {
  let write = false
  let json = false
  const positionals = []
  for (const argument of rest) {
    if (argument === '--write') {
      write = true
      continue
    }
    if (argument === '--json') {
      json = true
      continue
    }
    if (argument.startsWith('-')) throw new Error(`未知选项: ${argument}`)
    positionals.push(argument)
  }
  if (positionals.length !== 1) throw new Error('snapshot 需要一个 KEY 参数')
  const key = positionals[0]
  if (!PLAN_KEY_PATTERN.test(key)) {
    throw new Error(`KEY 格式无效: ${boundedQuote(key)}（${planKeyProblem(key)}）`)
  }
  return { command: 'snapshot', key, write, json }
}
