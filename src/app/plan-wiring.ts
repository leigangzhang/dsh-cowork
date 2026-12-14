/**
 * Mount the V0.7 plan runtime and its panel routes as one assembly step.
 *
 * The mount is the single gate for `superAgent`: when the host exposes no
 * interval timer the runtime is null and neither the plan presets nor the
 * panel route wire. Both registrations stay owned by the host fiber effects.
 */
import { mountPlanRuntime } from '../platform/plan-runtime.js'
import type { MountPlanRuntimeOptions, PlanRuntime, RuntimeHostContext } from '../platform/plan-runtime.js'
import { wirePlanPanel } from '../panel/plan-api.js'

/**
 * Mount the plan runtime and wire the panel routes only when it exists.
 * Returns the mounted runtime so the caller can gate the plan tools on it.
 */
export function mountPlanSurface(ctx: unknown, options: MountPlanRuntimeOptions): PlanRuntime | null {
  const runtime = mountPlanRuntime(ctx as RuntimeHostContext, options)
  // The host propagates a provided service to ctx.get() after apply returns,
  // so hand the freshly created runtime to the panel wiring directly.
  if (runtime !== null) wirePlanPanel(ctx, runtime)
  return runtime
}
