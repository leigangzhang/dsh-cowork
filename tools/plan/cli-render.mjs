import { PLAN_KEY_PATTERN } from './format.mjs'

export function render(args) {
  const [target] = args
  if (args.length !== 1 || !target || target.startsWith('-')) {
    throw new Error('render 需要一个 KEY 或文件参数')
  }
  if (!PLAN_KEY_PATTERN.test(target) && !/[\\/]|\.json$/u.test(target)) {
    throw new Error('render 的 KEY 格式无效')
  }
  return { command: 'render', target }
}

export async function printRender(snapshot, runtime, stdout) {
  const { renderPlanHtml } = await import('./render.mjs')
  stdout.write(renderPlanHtml(snapshot, runtime))
}
