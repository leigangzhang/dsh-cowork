/**
 * The operator names M1 §2 declares.
 *
 * This module imports nothing, because `npm run check:repo-rules` loads the baseline
 * validator in a clean copy without `node_modules`; the parser that implements
 * the operators needs the TypeScript dependency, the name list does not.
 */

/** The operator names M1 §2 declares, in table order. */
export const MUTATION_OPERATORS = Object.freeze([
  'comparison-boundary',
  'equality-negation',
  'logical',
  'logical-not',
  'condition-true',
  'condition-false',
  'arithmetic',
  'boolean-return-flip',
  'delete-guard',
  'delete-call',
  'nullish-fallback',
])
