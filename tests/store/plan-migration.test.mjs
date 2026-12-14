import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const {
  MigrationError,
  PLAN_STORE_SCHEMA_VERSION,
  PLAN_STORE_MIGRATION_STEPS,
  migratePlanStoreDocument,
} = await import('../../src/store/migration.ts')

test('the plan store schema version is registered with its migration step', () => {
  assert.equal(PLAN_STORE_SCHEMA_VERSION, 1)
  assert.deepEqual(PLAN_STORE_MIGRATION_STEPS, [{ from: 0, to: 1, name: 'versioned-envelope' }])
})

test('migrating a plan store document is idempotent and reports the step once', () => {
  const legacy = { entries: { key: { value: 1 } } }
  const first = migratePlanStoreDocument(legacy)
  assert.equal(first.document.version, 1)
  assert.deepEqual(first.report, {
    fromVersion: 0,
    toVersion: 1,
    migrated: true,
    steps: ['versioned-envelope'],
  })
  assert.deepEqual(legacy, { entries: { key: { value: 1 } } })
  const second = migratePlanStoreDocument(first.document)
  assert.equal(second.report.migrated, false)
  assert.deepEqual(second.report.steps, [])
  assert.deepEqual(second.document, first.document)
  const current = migratePlanStoreDocument({ version: 1, entries: {} })
  assert.equal(current.report.migrated, false)
})

test('a newer plan store schema and an invalid version are refused', () => {
  const newer = () => migratePlanStoreDocument({ version: 2 })
  assert.throws(newer, (error) => error instanceof MigrationError && error.code === 'migration/newer-version')
  assert.throws(() => migratePlanStoreDocument('not-object'), (error) => error instanceof MigrationError && error.code === 'migration/invalid')
  assert.throws(() => migratePlanStoreDocument({ version: -1 }), /non-negative integer/)
  assert.throws(() => migratePlanStoreDocument({ version: 1.5 }), /non-negative integer/)
})
