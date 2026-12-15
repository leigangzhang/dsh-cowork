/**
 * Static registry of the real-browser journeys.
 *
 * `tests/browser/manifest.json` owns the evidence metadata (environment,
 * journeys, summary, coverage claims); this module owns only the executable
 * mapping. `scripts/evidence/browser-panel.mjs` refuses a manifest scenario
 * without a runner and a runner without a manifest entry, so the two cannot
 * drift into a silently unexecuted check.
 *
 * The order is part of the fixture contract: the topic overview runs before the
 * inbox cards it seeds actions for, the layout switch leaves the panel narrow,
 * the four work-item modules run in their original sequence (entry → reading →
 * write → interaction), and the filter setup runs last so the reload restores
 * it.
 */
import { runPanelTopic } from './scenarios/panel-topic.mjs'
import { runPanelLayout } from './scenarios/panel-layout.mjs'
import { runPanelInbox } from './scenarios/panel-inbox.mjs'
import { runPanelRefresh } from './scenarios/panel-refresh.mjs'
import { runTopicArchive } from './scenarios/topic-archive.mjs'
import { runWorkItemSession } from './scenarios/work-item-session.mjs'
import { runWorkItemCore } from './scenarios/work-item-core.mjs'
import { runWorkItemEdit } from './scenarios/work-item-edit.mjs'
import { runWorkItemErrors } from './scenarios/work-item-errors.mjs'
import { runWorkItemViewer } from './scenarios/work-item-viewer.mjs'
import { runPanelFilter } from './scenarios/panel-filter.mjs'
import { runPanelRecovery } from './scenarios/panel-recovery.mjs'
import { runPlanOffLegacy } from './scenarios/plan-off-legacy.mjs'
import { runPlanPanel } from './scenarios/plan-panel.mjs'
import { runPlanPatch } from './scenarios/plan-patch.mjs'
import { runPlanEmpty } from './scenarios/plan-empty.mjs'
import { runTopicTopics } from './scenarios/topic-topics.mjs'
import { runTopicInbox } from './scenarios/topic-inbox.mjs'
import { runTopicMemory } from './scenarios/topic-memory.mjs'
import { runTopicActivity } from './scenarios/topic-activity.mjs'
import { runTopicEmpty } from './scenarios/topic-empty.mjs'
import { runTopicInteractions } from './scenarios/topic-interactions.mjs'
import { runDocumentPanel } from './scenarios/document-panel.mjs'
import { runDocumentAnnotations } from './scenarios/document-annotations.mjs'
import { runDocumentEdit } from './scenarios/document-edit.mjs'

export { engageSession } from './scenarios/shared.mjs'

/** Executable journey runners, keyed by manifest scenario id. */
export const BROWSER_SCENARIO_RUNNERS = new Map([
  ['panel-topic', runPanelTopic],
  ['panel-layout', runPanelLayout],
  ['panel-inbox', runPanelInbox],
  ['panel-refresh', runPanelRefresh],
  ['topic-archive', runTopicArchive],
  ['work-item-session', runWorkItemSession],
  ['work-item-core', runWorkItemCore],
  ['work-item-edit', runWorkItemEdit],
  ['work-item-errors', runWorkItemErrors],
  ['work-item-viewer', runWorkItemViewer],
  ['panel-filter', runPanelFilter],
  ['panel-recovery', runPanelRecovery],
  ['plan-off-legacy', runPlanOffLegacy],
  ['plan-panel', runPlanPanel],
  ['plan-patch', runPlanPatch],
  ['plan-empty', runPlanEmpty],
  ['topic-topics', runTopicTopics],
  ['topic-inbox', runTopicInbox],
  ['topic-memory', runTopicMemory],
  ['topic-activity', runTopicActivity],
  ['topic-empty', runTopicEmpty],
  ['topic-interactions', runTopicInteractions],
  ['document-panel', runDocumentPanel],
  ['document-annotations', runDocumentAnnotations],
  ['document-edit', runDocumentEdit],
])
