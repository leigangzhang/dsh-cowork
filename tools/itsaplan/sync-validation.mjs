/**
 * Read-only validation of the project setup and issue identity against the
 * plan mapping. Any mismatch is an error that aborts the whole preview.
 */
import { COLUMN_STATE_TYPES, FIELD_TYPES, SyncError } from './sync-rules.mjs'

function plain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function findById(list, id, kind) {
  if (!Array.isArray(list)) throw new SyncError('invalid_setup', `项目设置缺少 ${kind} 列表`)
  const matches = list.filter((item) => plain(item) && item.id === id)
  if (matches.length > 1) throw new SyncError('invalid_setup', `${kind} id 重复`)
  return matches[0]
}

function validateColumns(setup, mapping) {
  for (const [key, definition] of Object.entries(mapping.columns)) {
    const column = findById(setup.columns, definition.id, '列')
    if (column === undefined) throw new SyncError('column_deleted', `看板列 ${definition.name} 不存在`)
    if (column.projectId !== mapping.project.id || column.name !== definition.name) {
      throw new SyncError('column_renamed', `看板列 ${definition.name} 的项目或名称不符`)
    }
    if (column.stateType !== COLUMN_STATE_TYPES[key]) {
      throw new SyncError('column_type_changed', `看板列 ${definition.name} 类型不符`)
    }
  }
}

function validateFields(setup, mapping) {
  for (const [name, id] of Object.entries(mapping.fields)) {
    const field = findById(setup.customFields, id, 'customField')
    if (field === undefined) throw new SyncError('field_deleted', `字段 ${name} 不存在`)
    if (field.name !== name || (field.issueTypeId !== null && field.issueTypeId !== mapping.issueTypeId)) {
      throw new SyncError('field_renamed', `字段 ${name} 的名称或适用类型不符`)
    }
    if (field.fieldType !== FIELD_TYPES[name]) {
      throw new SyncError('field_type_changed', `字段 ${name} 类型不符`)
    }
  }
}

/** Verify the project and all mapped definitions before interpreting empty values. */
export function validateProjectSetup(setup, mapping) {
  if (!plain(setup) || !plain(setup.project)) throw new SyncError('invalid_setup', 'ItsaPlan 项目设置无效')
  if (setup.project.id !== mapping.project.id || setup.project.key !== mapping.project.key) {
    throw new SyncError('project_mismatch', 'ItsaPlan 项目与 mapping.json 不一致')
  }
  const issueType = findById(setup.issueTypes, mapping.issueTypeId, 'issueType')
  if (issueType === undefined || issueType.projectId !== mapping.project.id) {
    throw new SyncError('issue_type_missing', `issueType ${mapping.issueTypeId} 不存在或不属于项目`)
  }
  validateColumns(setup, mapping)
  validateFields(setup, mapping)
}

function initiativeIdOf(issue) {
  const direct = issue.initiativeId
  const nested = plain(issue.initiative) ? issue.initiative.id : null
  if (direct !== null && direct !== undefined && nested !== null && nested !== undefined && direct !== nested) {
    throw new SyncError('identity_mismatch', `issue ${String(issue.id)} 的 Initiative 自相矛盾`)
  }
  return nested ?? direct ?? null
}

/** Verify the issue belongs to the mapped project, type and Plan initiative. */
export function validateIssueIdentity(issue, mapping, plan) {
  if (!plain(issue)) throw new SyncError('invalid_issue', 'ItsaPlan issue 数据无效')
  if (!Number.isSafeInteger(issue.id) || issue.id < 1 || issue.projectId !== mapping.project.id) {
    throw new SyncError('identity_mismatch', `issue ${String(issue.id)} 不属于项目 ${mapping.project.key}`)
  }
  if (issue.typeId !== mapping.issueTypeId) {
    throw new SyncError('identity_mismatch', `issue ${String(issue.id)} 不是 Task 类型`)
  }
  if (initiativeIdOf(issue) !== plan.initiativeId) {
    throw new SyncError('identity_mismatch', `issue ${String(issue.id)} 不属于 Plan ${mapping.project.key} 的 Initiative`)
  }
  return issue
}

/** Archived when the issue flag, archivedAt, or Archived column says so. */
export function isArchivedIssue(issue, mapping) {
  return issue.archived === true ||
    (issue.archivedAt !== null && issue.archivedAt !== undefined && issue.archivedAt !== '') ||
    issue.columnId === mapping.columns.archived.id
}
