/**
 * 尚未实现的规则模块：`tests/rules/<模块>.pending` 文件存在，就表示该模块还没实现，
 * 它的表格用例以 node:test 的 todo 运行——失败会在输出里显示（# TODO），但不让
 * `npm run check:repo-rules` 变红。
 *
 * DSH 补完某个模块的实现后删掉它的 `.pending` 文件；从此它的用例就是硬门禁。
 * 只能删，不能加回去；用例的期望值不能改（见 AGENTS.md）。
 * 每个模块一个标记文件，是为了让并行的工单不改同一个文件。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export function isPending(module) {
  return existsSync(join(HERE, `${module}.pending`))
}

/** 给 node:test 的 options：模块未实现时标为 todo。 */
export function ruleOptions(module       )                    {
  return isPending(module) ? { todo: `${module} 尚未实现（tests/rules/${module}.pending）` } : {}
}
