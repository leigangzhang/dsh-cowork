/**
 * User-facing `dev:plan` command words shared by the CLI parser and the
 * reference checker.
 *
 * This module has no imports and no executable entry point, so importing it
 * (including transitively through `check.mjs`) never runs CLI startup code.
 */
export const PLAN_COMMANDS = Object.freeze([
  'validate',
  'show',
  'render',
  'index',
  'lease',
  'gate',
  'handoff',
  'merge',
  'reopen',
  'dispatch',
  'done',
  'review',
  'snapshot',
  'sync',
  'inbox',
  'doctor',
])
