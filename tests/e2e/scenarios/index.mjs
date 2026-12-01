/**
 * Static scenario registry for the versioned E2E lane.
 *
 * The manifest owns scenario metadata (mode, environment, summary, coverage);
 * this module owns the executable module for each id. A static registry keeps every
 * scenario reachable for dead-code analysis and lets the runner fail before it
 * boots a host when the manifest and the registry disagree. The guard test
 * proves both directions of that mapping.
 */

import { artifactChainId, runArtifactChain } from './artifact-chain.mjs'
import { artifactRecoveryId, runArtifactRecovery } from './artifact-recovery.mjs'
import { defaultBaselineId, runDefaultBaseline } from './default-baseline.mjs'
import { liveArtifactChainId, runLiveArtifactChain, timeoutMs as liveArtifactChainTimeoutMs } from './live-artifact-chain.mjs'
import { liveMasterChainId, runLiveMasterChain, timeoutMs as liveMasterChainTimeoutMs } from './live-master-chain.mjs'
import { masterChainId, runMasterChain } from './master-chain.mjs'
import { mergeConflictId, runMergeConflict } from './merge-conflict.mjs'
import { reviewMergeId, runReviewMerge } from './review-merge.mjs'
import { reviewRevisionId, runReviewRevision } from './review-revision.mjs'
import { routeResolvedMatchId, runRouteResolvedMatch } from './route-resolved-match.mjs'
import { topicBashId, runTopicBash } from './topic-bash.mjs'
import { topicPanelId, runTopicPanel } from './topic-panel.mjs'

/**
 * Every scenario module, keyed by the id the manifest declares.
 *
 * A live-model scenario carries its own per-turn budget; a keyless scenario
 * keeps the lane's flat budget.
 */
export const SCENARIOS = new Map([
  [artifactChainId, { id: artifactChainId, run: runArtifactChain }],
  [artifactRecoveryId, { id: artifactRecoveryId, run: runArtifactRecovery }],
  [defaultBaselineId, { id: defaultBaselineId, run: runDefaultBaseline }],
  [liveArtifactChainId, { id: liveArtifactChainId, run: runLiveArtifactChain, timeoutMs: liveArtifactChainTimeoutMs }],
  [liveMasterChainId, { id: liveMasterChainId, run: runLiveMasterChain, timeoutMs: liveMasterChainTimeoutMs }],
  [masterChainId, { id: masterChainId, run: runMasterChain }],
  [mergeConflictId, { id: mergeConflictId, run: runMergeConflict }],
  [reviewMergeId, { id: reviewMergeId, run: runReviewMerge }],
  [reviewRevisionId, { id: reviewRevisionId, run: runReviewRevision }],
  [routeResolvedMatchId, { id: routeResolvedMatchId, run: runRouteResolvedMatch }],
  [topicBashId, { id: topicBashId, run: runTopicBash }],
  [topicPanelId, { id: topicPanelId, run: runTopicPanel }],
])
