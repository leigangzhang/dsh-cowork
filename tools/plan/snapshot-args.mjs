/**
 * Parse `snapshot <KEY> [--finish <TASK> --by <名称>] [--write] [--json]`.
 *
 * Export previews by default; `--finish` selects the local-only Finish writer
 * and `--write` is the only mode that changes `.plan/<KEY>.lock.json`.
 */
import { boundedQuote, PLAN_KEY_PATTERN, planKeyProblem } from './format.mjs'

const MAX_BY_LENGTH = 100
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/u

function optionValue(rest, index, option) {
  const value = rest[index + 1]
  if (value === undefined || value === '' || value.startsWith('-')) {
    throw new Error(`${option} 需要一个值`)
  }
  return value
}

function validateBy(raw) {
  if (CONTROL_CHARACTERS.test(raw)) throw new Error('--by 不能包含控制字符')
  const by = raw.trim()
  if (by === '') throw new Error('--by 不能为空')
  if (Array.from(by).length > MAX_BY_LENGTH) {
    throw new Error(`--by 不能超过 ${String(MAX_BY_LENGTH)} 个字符`)
  }
  return by
}

function validateFinishTask(raw) {
  if (/\s/u.test(raw) || CONTROL_CHARACTERS.test(raw)) throw new Error('--finish 的 Task KEY 无效')
  return raw
}

function readFinishOption(rest, index, option, current) {
  if (current !== null) throw new Error(`${option} 不能重复`)
  const value = optionValue(rest, index, option)
  return option === '--finish' ? validateFinishTask(value) : validateBy(value)
}

function finishFields(finish, by) {
  if ((finish === null) !== (by === null)) throw new Error('--finish 必须与 --by 同时给出')
  return finish === null ? {} : { finish, by }
}

function setFinishOption(raw, rest, index, argument) {
  const current = argument === '--finish' ? raw.finish : raw.by
  const value = readFinishOption(rest, index, argument, current)
  if (argument === '--finish') raw.finish = value
  else raw.by = value
}

function parseRawOptions(rest) {
  const raw = { write: false, json: false, finish: null, by: null, positionals: [] }
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]
    if (argument === '--write') { raw.write = true; continue }
    if (argument === '--json') { raw.json = true; continue }
    if (argument === '--finish' || argument === '--by') {
      setFinishOption(raw, rest, index, argument)
      index += 1
      continue
    }
    if (argument.startsWith('-')) throw new Error(`未知选项: ${argument}`)
    raw.positionals.push(argument)
  }
  return raw
}

export function parseSnapshotArgs(rest) {
  const raw = parseRawOptions(rest)
  if (raw.positionals.length !== 1) throw new Error('snapshot 需要一个 KEY 参数')
  const key = raw.positionals[0]
  if (!PLAN_KEY_PATTERN.test(key)) {
    throw new Error(`KEY 格式无效: ${boundedQuote(key)}（${planKeyProblem(key)}）`)
  }
  return { command: 'snapshot', key, write: raw.write, json: raw.json, ...finishFields(raw.finish, raw.by) }
}
