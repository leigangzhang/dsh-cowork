import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'
const errorText = await import('../../src/client/error-text.ts')
const contract = await import('../../src/panel/plan-contract.ts')

test('every panel route error code maps to a Chinese line', () => {
  for (const code of contract.PLAN_PANEL_ERROR_CODES) {
    const text = errorText.panelErrorCodeText(code)
    assert.ok(text.length > 0, code)
    assert.notEqual(text, code)
    assert.equal(errorText.panelErrorText({ code, message: 'raw' }), text)
  }
})

test('unknown codes and plain failures keep their detail visible', () => {
  assert.equal(errorText.panelErrorCodeText('other/code'), '操作失败（other/code）')
  assert.equal(errorText.panelErrorText({ code: 'other/code', message: 'raw' }), 'raw（other/code）')
  assert.equal(errorText.panelErrorText({ code: 'other/code' }), '操作失败（other/code）')
  assert.equal(errorText.panelErrorText(new Error('boom')), 'boom')
  assert.equal(errorText.panelErrorText('plain'), 'plain')
  assert.equal(errorText.panelErrorText(null), '请求失败，请稍后重试。')
  assert.equal(errorText.panelErrorText({}), '请求失败，请稍后重试。')
  assert.equal(errorText.panelErrorText({ message: 7 }), '请求失败，请稍后重试。')
  assert.equal(errorText.panelErrorText({ code: 7 }), '请求失败，请稍后重试。')
  assert.equal(errorText.panelErrorText({ code: '' }), '请求失败，请稍后重试。')
})

test('retryability is limited to timeout and internal failures', () => {
  assert.equal(errorText.panelErrorRetryable('session/list-timeout'), true)
  assert.equal(errorText.panelErrorRetryable('internal'), true)
  assert.equal(errorText.panelErrorRetryable('stale_revision'), false)
  assert.equal(errorText.panelErrorRetryable(null), false)
})

test('diagram render failures keep a Pele location and normalize other throws', () => {
  assert.deepEqual(errorText.diagramFailureFields({ line: 4, column: 7, snippet: 'flowchart', message: 'bad' }), {
    message: '[object Object]',
    line: 4,
    column: 7,
    snippet: 'flowchart',
  })
  const error = Object.assign(new Error('bad diagram'), { line: 2, column: 3, snippet: 'A-->B' })
  assert.deepEqual(errorText.diagramFailureFields(error), { message: 'bad diagram', line: 2, column: 3, snippet: 'A-->B' })
  assert.deepEqual(errorText.diagramFailureFields(Object.assign(new Error('no snippet'), { line: 5, column: '3' })), {
    message: 'no snippet',
    line: 5,
    column: 0,
    snippet: '',
  })
  assert.deepEqual(errorText.diagramFailureFields('plain failure'), { message: 'plain failure', line: 0, column: 0, snippet: '' })
  assert.deepEqual(errorText.diagramFailureFields({ line: 0 }), { message: '[object Object]', line: 0, column: 0, snippet: '' })
})
