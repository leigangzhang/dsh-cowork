/**
 * One child process of the cross-process merge tests.
 *
 * The test spawns two of these against one repository so the merge lock is
 * exercised across real OS processes, not two calls sharing this process. The
 * child waits for `go\n` on stdin after it registers the tool, so the parent
 * releases both contenders at the same instant; it then prints one
 * `RESULT <json>` line with the tool result and exits 0. A merge that throws
 * exits non-zero, which the parent reports as a failed child.
 *
 * Usage: node merge-child.mjs <repo> <workItemId> [mergeLockWaitMs]
 */
import './ts-hook.mjs'

const [repo, workItemId, waitMs] = process.argv.slice(2)
if (!repo || !workItemId) {
  process.stderr.write('usage: merge-child.mjs <repo> <workItemId> [mergeLockWaitMs]\n')
  process.exit(2)
}

const { registerCheckoutTools } = await import('../../src/tools/isolation.ts')

const registry = new Map()
const host = {
  tools: {
    register(definition) {
      registry.set(definition.name, definition)
      return () => registry.delete(definition.name)
    },
  },
}
const deps = {
  sessionController: { list: async () => ({ items: [] }) },
  workspaceRegistry: {
    resolveByPath: async () => undefined,
    create: async () => ({}),
    delete: async () => true,
    archiveSession: async () => {},
  },
  agentPresets: { register: async () => async () => {} },
  clock: () => new Date('2026-11-08T04:00:00.000Z'),
  ...(waitMs === undefined ? {} : { mergeLockWaitMs: Number(waitMs) }),
}
registerCheckoutTools(host, deps)
const merge = registry.get('cowork_checkout_merge')

process.stdout.write('READY\n')
await new Promise((resolve) => process.stdin.once('data', resolve))

const result = await merge.execute(
  { workItemId },
  { agent: { id: 'session-master', session: { header: { cwd: repo } } } },
)
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`)
process.stdin.pause()
