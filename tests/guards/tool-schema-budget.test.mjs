import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
import { BUSINESS_TOOL_ORDER, LEGACY_TOOL_ORDER } from '../support/public-surface.mjs'

/**
 * Context-cost guard for the tool surface (audit item 10).
 *
 * The host sends every registered tool's definition to the model on every call.
 * This plugin registers its business tools at the profile level; per-role
 * trimming (V0.7 L8) hides tools from a role's model-visible set but the
 * serialized schema below is still the ceiling for the registered surface.
 * The budget is therefore a hard ceiling: changing a description, parameter, or
 * enum grows the payload and fails here until the budget is raised on purpose.
 *
 * Budget provenance: 16,523 B measured at base 14e8b0c, raised to 17,223 B when
 * `cowork_artifact_create` joined the surface, to 18,546 B when
 * `cowork_artifact_comments`/`cowork_artifact_reply` joined it, to 19,308 B
 * when `cowork_artifact_attach` joined it, to 21,433 B when `cowork_wait`,
 * `cowork_approval_list`, and `cowork_approval_decide` joined it, and to
 * 27,083 B when the five V0.7 plan-layer tools (`cowork_plan`,
 * `cowork_plan_submit`, `cowork_task_report`, `cowork_message`,
 * `cowork_document`) joined with `Config.superAgent` on (sum of
 * `JSON.stringify({ name, description, parameters })` over the 34 registered
 * tools; PLAN-V0.7 §4.4 and §12 D3 set the rule, the byte count is this step's
 * measurement). With the switch off the legacy twenty-nine tools stay at
 * 21,411 B (the old cap was 21,433 B). Trimming the schema passes; growth fails.
 */
const TOOL_SCHEMA_BUDGET_BYTES = 27_083
/** The legacy twenty-nine-tool surface measured before the plan layer joined (old cap 21,433 B). */
const LEGACY_TOOL_SCHEMA_BYTES = 21_411

/** The fields the model receives for one tool; `execute`/`output` stay host-side. */
const SERIALIZED_FIELDS = ['name', 'description', 'parameters']

const { apply } = await import('../../src/app/apply.ts')

/** Serialized definition of one registered tool, in the shape the model sees. */
function serializedTool(tool) {
  const definition = {}
  for (const field of SERIALIZED_FIELDS) definition[field] = tool[field]
  return JSON.stringify(definition)
}

const schemaBytes = (tools) => tools.reduce(
  (total, tool) => total + Buffer.byteLength(serializedTool(tool), 'utf8'),
  0,
)

/**
 * Minimal host that records tool registrations. `apply` also mounts the panel
 * API, presets, and memory section; those registrations are accepted silently
 * because this test only measures the tool surface.
 */
function fakeHost() {
  const tools = []
  const presets = []
  const connection = { fetch: { register: () => () => {} } }
  const ctx = {
    get: (name) => (name === 'connection' ? connection : undefined),
    effect(callback) {
      return callback()
    },
    webServer: { register: () => () => {} },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    on: () => () => {},
    logger: { info() {}, warn() {} },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: {},
    agentPresets: {
      list: async () => presets,
      remoteExportList: async () => ({ presets }),
      register: async (definition) => {
        presets.push(definition)
        return async () => {}
      },
    },
    agents: { list: () => [] },
    interval: () => () => {},
  }
  return { ctx, tools }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('the thirty-four business tools stay inside the measured schema budget', async () => {
  const host = fakeHost()
  apply(host.ctx, { repoPath: '', promptTimeoutMs: 120_000, enableDevRoutes: false, superAgent: true })
  await settle()

  assert.equal(host.tools.length, 34, 'the budget assumes exactly the thirty-four business tools with superAgent on')
  assert.deepEqual(host.tools.map((tool) => tool.name), BUSINESS_TOOL_ORDER)
  for (const tool of host.tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.trim() !== '', `${tool.name} needs a description`)
    assert.equal(tool.parameters.type, 'object', `${tool.name} must expose an object schema`)
  }

  const total = schemaBytes(host.tools)
  console.log(`# serialized tool schema: ${total} B / ${TOOL_SCHEMA_BUDGET_BYTES} B (${host.tools.length} tools)`)
  assert.ok(
    total <= TOOL_SCHEMA_BUDGET_BYTES,
    `the tool schema is ${total} B, over the ${TOOL_SCHEMA_BUDGET_BYTES} B budget; trim it or raise the budget deliberately`,
  )
})

test('superAgent off keeps the legacy twenty-nine-tool surface unchanged', async () => {
  const host = fakeHost()
  apply(host.ctx, { repoPath: '', promptTimeoutMs: 120_000, enableDevRoutes: false, superAgent: false })
  await settle()

  assert.equal(host.tools.length, 29, 'the switch off registers the legacy twenty-nine tools only')
  assert.deepEqual(host.tools.map((tool) => tool.name), LEGACY_TOOL_ORDER)
  const legacy = schemaBytes(host.tools)
  console.log(`# legacy tool schema: ${legacy} B / ${LEGACY_TOOL_SCHEMA_BYTES} B (${host.tools.length} tools)`)
  assert.equal(legacy, LEGACY_TOOL_SCHEMA_BYTES, 'the legacy tool schemas must not drift with the plan layer off')
})

test('the budget rejects one more tool on this surface', async () => {
  // A negative control: the surface already sits at its ceiling, so adding a
  // tool with an ordinary description must push the same arithmetic over the
  // budget. This proves the assertion above can go red, not just compute a sum.
  const host = fakeHost()
  apply(host.ctx, { repoPath: '', promptTimeoutMs: 120_000, enableDevRoutes: false, superAgent: true })
  await settle()

  const grown = schemaBytes([...host.tools, {
    name: 'cowork_extra',
    description: 'A thirty-fifth tool that this plugin does not ship.',
    parameters: { type: 'object', properties: {} },
  }])
  assert.ok(grown > TOOL_SCHEMA_BUDGET_BYTES, `a grown surface must exceed the budget, got ${grown} B`)
})
