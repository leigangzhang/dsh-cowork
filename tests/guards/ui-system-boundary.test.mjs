import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkForbiddenRegex } from '../../tools/doc-gate-engine.mjs'

const workflow = JSON.parse(readFileSync(new URL('../../tools/workflow.json', import.meta.url), 'utf8'))
const check = workflow.checks.find(entry => entry.id === 'ui-system-host-neutral')

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'cowork-ui-boundary-'))
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  return root
}

test('ui-system-host-neutral rejects a runtime reference in an active rule', () => {
  assert.ok(check, 'ui-system-host-neutral check must be registered')
  const root = fixture({
    '.agents/skills/client-ui-write/references/styling.md': 'Use var(--dsw-alias-label-primary).\n',
    '.agents/skills/client-ui-write/references/cowork-ui.md': 'DeepSeek Harness and --dsw-alias-label-primary are historical references.\n',
  })
  try {
    const problems = checkForbiddenRegex(root, check)
    assert.equal(problems.length, 1)
    assert.match(problems[0], /\.agents\/skills\/client-ui-write\/references\/styling\.md:1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ui-system-host-neutral accepts a host-neutral design rule and exempts the product-facts reference', () => {
  const root = fixture({
    '.agents/skills/client-ui-write/references/styling.md': 'Use the semantic role and let the runtime adapter resolve it.\n',
    '.agents/skills/client-ui-write/references/cowork-ui.md': 'DeepSeek Harness and --dsw-alias-label-primary are historical references.\n',
  })
  try {
    assert.deepEqual(checkForbiddenRegex(root, check), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
