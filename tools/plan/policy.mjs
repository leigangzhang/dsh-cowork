import { createHash } from 'node:crypto'
import single from './pipelines/impl-review.json' with { type: 'json' }
import parallel from './pipelines/impl-parallel.json' with { type: 'json' }

const templates = new Set([single.name, parallel.name])

export function policyDigest(text) {
  return text === null ? null : createHash('sha256').update(text).digest('hex')
}

export function readPolicy(text) {
  if (text === null) return null
  if (typeof text !== 'string') throw new Error('invalid policy')
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error('invalid policy', { cause: error })
  }
  if (!value || Object.keys(value).length !== 1 || !templates.has(value.template)) {
    throw new Error('invalid policy')
  }
  return value.template
}

function checkLeaseExpiry(lease, now) {
  if (!Number.isFinite(now) || !Number.isFinite(lease.expiresAt) || now >= lease.expiresAt) {
    throw new Error('lease expired')
  }
}

export function requireLease(lease, session, generation, now, scope) {
  if (!lease || lease.scope !== scope || lease.session !== session || lease.generation !== generation) {
    throw new Error('lease identity mismatch')
  }
  if (!Number.isSafeInteger(generation) || generation < 1 || lease.released) {
    throw new Error('invalid lease')
  }
  checkLeaseExpiry(lease, now)
}

export function requireCoordinator(context) {
  const { plan, session, generation, coordinators, lease, now } = context
  if (!plan || !session || coordinators?.get(plan) !== session) throw new Error('coordinator required')
  if (lease?.plan !== plan) throw new Error('lease plan mismatch')
  requireLease(lease, session, generation, now, 'plan')
}

export function preparePolicy(context, template) {
  requireCoordinator(context)
  readPolicy(context.policy)
  if (!templates.has(template)) throw new Error('invalid policy template')
  const { plan, session, generation, version, policy } = context
  if (!Number.isSafeInteger(version) || version < 0 || version === Number.MAX_SAFE_INTEGER) {
    throw new Error('invalid policy version')
  }
  return Object.freeze({ plan, session, generation, version, digest: policyDigest(policy), template })
}

function checkProposal(current, proposal) {
  if (current.generation !== proposal.generation || current.session !== proposal.session) {
    throw new Error('coordinator generation changed')
  }
  if (current.plan !== proposal.plan || current.version !== proposal.version || current.digest !== proposal.digest) {
    throw new Error('policy conflict')
  }
}

// The injected synchronous port serializes lease changes, readers and writers.
// publish only installs the precomputed state after the temporary file is replaced.
export function commitPolicy(proposal, port) {
  return port.withLock(() => {
    const context = port.read()
    const current = preparePolicy(context, proposal.template)
    checkProposal(current, proposal)
    const policy = JSON.stringify({ template: current.template }) + '\n'
    const updated = { ...context, policy, version: current.version + 1 }
    port.replace(policy)
    port.publish(updated)
    return updated
  })
}
