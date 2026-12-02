/**
 * Static scenario registry for the versioned E2E lane.
 *
 * The manifest owns scenario metadata (mode, summary, coverage); this module
 * owns the executable module for each id. A static registry keeps every
 * scenario reachable for dead-code analysis and lets the runner fail before it
 * boots a host when the manifest and the registry disagree. The guard test
 * proves both directions of that mapping.
 */

import { artifactChainId, runArtifactChain } from './artifact-chain.mjs'
import { artifactRecoveryId, runArtifactRecovery } from './artifact-recovery.mjs'
import { firstUseId, runFirstUse } from './first-use.mjs'
import { hostRestartId, runHostRestart } from './host-restart.mjs'
import { liveArtifactChainId, runLiveArtifactChain, timeoutMs as liveArtifactChainTimeoutMs } from './live-artifact-chain.mjs'
import { liveMasterChainId, runLiveMasterChain, timeoutMs as liveMasterChainTimeoutMs } from './live-master-chain.mjs'
import { masterChainFaults, masterChainId, runMasterChain } from './master-chain.mjs'
import { mergeConflictFaults, mergeConflictId, runMergeConflict } from './merge-conflict.mjs'
import { mergeOnMainId, runMergeOnMain } from './merge-on-main.mjs'
import { restartReviewPendingId, runRestartReviewPending } from './restart-review-pending.mjs'
import { reviewAbortFaults, reviewAbortId, runReviewAbort } from './review-abort.mjs'
import { reviewMergeFaults, reviewMergeId, runReviewMerge } from './review-merge.mjs'
import { reviewRevisionFaults, reviewRevisionId, runReviewRevision } from './review-revision.mjs'
import { routeDeliveryFaults, routeDeliveryId, runRouteDelivery } from './route-delivery.mjs'
import { topicBashId, runTopicBash } from './topic-bash.mjs'
import { topicPanelFaults, topicPanelId, runTopicPanel } from './topic-panel.mjs'

/**
 * Every scenario module, keyed by the id the manifest declares.
 *
 * A live-model scenario carries its own per-turn budget; a keyless scenario
 * keeps the lane's flat budget.
 */
export const SCENARIOS = new Map([
  [artifactChainId, { id: artifactChainId, run: runArtifactChain }],
  [artifactRecoveryId, { id: artifactRecoveryId, run: runArtifactRecovery }],
  [firstUseId, { id: firstUseId, run: runFirstUse }],
  [hostRestartId, { id: hostRestartId, run: runHostRestart }],
  [liveArtifactChainId, { id: liveArtifactChainId, run: runLiveArtifactChain, timeoutMs: liveArtifactChainTimeoutMs }],
  [liveMasterChainId, { id: liveMasterChainId, run: runLiveMasterChain, timeoutMs: liveMasterChainTimeoutMs }],
  [masterChainId, { id: masterChainId, run: runMasterChain, faults: masterChainFaults }],
  [mergeConflictId, { id: mergeConflictId, run: runMergeConflict, faults: mergeConflictFaults }],
  [mergeOnMainId, { id: mergeOnMainId, run: runMergeOnMain }],
  [restartReviewPendingId, { id: restartReviewPendingId, run: runRestartReviewPending }],
  [reviewAbortId, { id: reviewAbortId, run: runReviewAbort, faults: reviewAbortFaults }],
  [reviewMergeId, { id: reviewMergeId, run: runReviewMerge, faults: reviewMergeFaults }],
  [reviewRevisionId, { id: reviewRevisionId, run: runReviewRevision, faults: reviewRevisionFaults }],
  [routeDeliveryId, { id: routeDeliveryId, run: runRouteDelivery, faults: routeDeliveryFaults }],
  [topicBashId, { id: topicBashId, run: runTopicBash }],
  [topicPanelId, { id: topicPanelId, run: runTopicPanel, faults: topicPanelFaults }],
])
