/**
 * The three plan view stylesheets mount once per screen and carry their own
 * data key; without a document they are no-ops.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { ensureActivityStreamStyles } = await import('../../../src/client/plan/activity-styles.ts')
const { ensureProjectMemoryStyles } = await import('../../../src/client/plan/memory-styles.ts')
const { ensurePlanDagStyles } = await import('../../../src/client/plan/plan-dag-styles.ts')
const { ensurePlanGanttStyles } = await import('../../../src/client/plan/plan-gantt-styles.ts')
const { ensurePlanListStyles } = await import('../../../src/client/plan/plan-list-styles.ts')
const { ensureRunParamsStyles } = await import('../../../src/client/plan/run-params-styles.ts')
const { ensureTopicListStyles } = await import('../../../src/client/plan/topic-styles.ts')

function fakeDocument() {
  const children = []
  const selectors = []
  const document = {
    children,
    selectors,
    createElement(tagName) {
      assert.equal(tagName, 'style')
      return { tagName, dataset: {}, textContent: '' }
    },
    querySelector(selector) {
      selectors.push(selector)
      const match = /data-cwl-css="([^"]+)"/.exec(selector)
      return children.find((node) => match !== null && node.dataset.cwlCss === match[1]) ?? null
    },
    head: {
      appendChild(node) {
        children.push(node)
        return node
      },
    },
  }
  return document
}

const VIEWS = [
  { name: 'activity', ensure: ensureActivityStreamStyles },
  { name: 'memory', ensure: ensureProjectMemoryStyles },
  { name: 'plan-dag', ensure: ensurePlanDagStyles },
  { name: 'plan-gantt', ensure: ensurePlanGanttStyles },
  { name: 'plan-list', ensure: ensurePlanListStyles },
  { name: 'run-params', ensure: ensureRunParamsStyles },
  { name: 'topic', ensure: ensureTopicListStyles },
]

test('style sheets mount once per key and are no-ops without a document', () => {
  for (const view of VIEWS) {
    assert.equal(globalThis.document, undefined)
    assert.doesNotThrow(() => view.ensure())
  }
  for (const view of VIEWS) {
    const document = fakeDocument()
    globalThis.document = document
    try {
      view.ensure()
      view.ensure()
      assert.equal(document.children.length, 1, `${view.name} mounts one tag`)
      const [tag] = document.children
      assert.equal(tag.dataset.cwlCss, view.name)
      assert.ok(tag.textContent.includes('.cwk-root'), `${view.name} mounts its stylesheet text`)
      assert.equal(document.selectors.length, 2)
      assert.ok(document.selectors.every((selector) => selector.includes(`data-cwl-css="${view.name}"`)))
    } finally {
      delete globalThis.document
    }
  }
})
