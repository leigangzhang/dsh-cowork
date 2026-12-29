import test from 'node:test'
import assert from 'node:assert/strict'
import { instructionJson } from '../../scripts/lib/scripted-model.mjs'

/** One instruction prompt with optional host text after the arguments. */
function instruction(args, tail = '') {
  return `Call cowork_route exactly once with these arguments (JSON): ${JSON.stringify(args)}${tail}`
}

test('parses nested arguments with braces, escaped quotes, and backslashes', () => {
  const args = {
    title: 'a "quoted" \\ path {x}',
    nested: { child: { value: 1 }, list: ['{', '"'] },
  }
  assert.deepEqual(instructionJson(instruction(args)), args)
})

test('ignores trailing host reminders after the balanced argument object', () => {
  const args = { title: 'ignored reminder tail' }
  const reminders = '\n<system-reminder>first reminder</system-reminder>\n<system-reminder>second reminder with {"not":"args"}</system-reminder>'
  assert.deepEqual(instructionJson(instruction(args, reminders)), args)
})

test('does not select a parameter marker inside the argument string', () => {
  const args = { title: 'arguments (JSON): literal' }
  assert.deepEqual(instructionJson(instruction(args)), args)
})

test('does not select a parameter marker and object from a trailing reminder', () => {
  const args = { title: 'original instruction' }
  const reminder = '\n<system-reminder>Call cowork_topic_create with these arguments (JSON): {"title":"from reminder"}</system-reminder>'
  assert.deepEqual(instructionJson(instruction(args, reminder)), args)
})

test('returns null for a missing, incomplete, or non-object parameter value', () => {
  assert.equal(instructionJson('Call cowork_project_init exactly once with no arguments.'), null)
  assert.equal(instructionJson('Call cowork_route with these arguments (JSON): {"title":"unclosed"'), null)
  assert.equal(instructionJson('Call cowork_route with these arguments (JSON): "not an object"'), null)
})
