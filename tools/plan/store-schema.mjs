export const SCHEMA_V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_duplicate BEFORE INSERT ON events
WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TABLE plan_state (
  plan_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'active', 'paused', 'done', 'cancelled')),
  goal TEXT NOT NULL,
  autonomy TEXT NOT NULL CHECK (autonomy IN ('manual', 'auto-low', 'auto')),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE task_state (
  task_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'reserved', 'dispatched', 'running', 'reported',
    'in_review', 'merge_ready', 'done', 'blocked', 'suspect', 'replanning', 'cancelled'
  )),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  plan_rev INTEGER NOT NULL,
  ready_since TEXT,
  document_id TEXT
) STRICT;
CREATE TABLE assignment_state (
  assignment_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task_state(task_id),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'dispatched', 'running', 'released')),
  topic_id TEXT,
  session_id TEXT,
  document_id TEXT,
  reserved_at TEXT NOT NULL,
  dispatched_at TEXT,
  started_at TEXT,
  last_progress_at TEXT,
  released_at TEXT,
  tokens_at_start INTEGER,
  tokens_at_end INTEGER,
  progress REAL
) STRICT;
`


export const SCHEMA_V2 = `
CREATE TABLE leases (
  lease_key TEXT PRIMARY KEY CHECK (lease_key = 'plan' OR (lease_key LIKE 'task:%' AND lease_key <> 'task:')),
  holder_session TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
) STRICT;
CREATE TRIGGER leases_no_delete BEFORE DELETE ON leases
BEGIN
  SELECT RAISE(ABORT, 'leases cannot be deleted');
END;
CREATE TRIGGER leases_generation_monotonic BEFORE UPDATE ON leases
WHEN NEW.generation < OLD.generation
BEGIN
  SELECT RAISE(ABORT, 'lease generation cannot decrease');
END;
CREATE TRIGGER leases_holder_needs_generation BEFORE UPDATE ON leases
WHEN NEW.generation = OLD.generation AND NEW.holder_session <> OLD.holder_session
BEGIN
  SELECT RAISE(ABORT, 'lease holder change requires a new generation');
END;
CREATE TABLE command_log (
  idempotency_key TEXT PRIMARY KEY,
  command TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER command_log_no_update BEFORE UPDATE ON command_log
BEGIN
  SELECT RAISE(ABORT, 'command_log is append-only');
END;
CREATE TRIGGER command_log_no_delete BEFORE DELETE ON command_log
BEGIN
  SELECT RAISE(ABORT, 'command_log is append-only');
END;
`

export const SCHEMA_V3 = `
CREATE TABLE submissions (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  assignment_id TEXT NOT NULL,
  head TEXT NOT NULL,
  base TEXT NOT NULL,
  session_id TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  reported_event_seq INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
) STRICT;
CREATE TRIGGER submissions_no_update BEFORE UPDATE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are append-only');
END;
CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are append-only');
END;
CREATE TABLE reviews (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'needs_revision')),
  model TEXT NOT NULL,
  reviewer_session TEXT NOT NULL,
  review_url TEXT,
  reviewed_at TEXT NOT NULL,
  recorded_event_seq INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
) STRICT;
CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews are append-only');
END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews are append-only');
END;
`

export const SCHEMA_V4 = `
CREATE TABLE gates (
  gate_id TEXT PRIMARY KEY,
  task_id TEXT,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  answered_at TEXT
) STRICT;
CREATE TRIGGER gates_no_delete BEFORE DELETE ON gates
BEGIN
  SELECT RAISE(ABORT, 'gates cannot be deleted');
END;
CREATE TRIGGER gates_answer_once BEFORE UPDATE ON gates
WHEN OLD.answer IS NOT NULL
  OR NEW.gate_id IS NOT OLD.gate_id
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.question IS NOT OLD.question
  OR NEW.options_json IS NOT OLD.options_json
  OR NEW.opened_by IS NOT OLD.opened_by
  OR NEW.opened_at IS NOT OLD.opened_at
  OR NEW.answer IS NULL
  OR NEW.answered_by IS NULL
  OR NEW.answered_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'gates only allow one answer update');
END;
CREATE TABLE merges (
  task_id TEXT PRIMARY KEY,
  submission_seq INTEGER NOT NULL CHECK (submission_seq >= 1),
  pr INTEGER NOT NULL CHECK (pr >= 1),
  head TEXT NOT NULL,
  merge_commit TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  merged_event_seq INTEGER NOT NULL
) STRICT;
CREATE TRIGGER merges_no_update BEFORE UPDATE ON merges
BEGIN
  SELECT RAISE(ABORT, 'merges are append-only');
END;
CREATE TRIGGER merges_no_delete BEFORE DELETE ON merges
BEGIN
  SELECT RAISE(ABORT, 'merges cannot be deleted');
END;
CREATE TABLE merge_intents (
  task_id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL,
  pr INTEGER NOT NULL CHECK (pr >= 1),
  head TEXT NOT NULL,
  review_marker TEXT NOT NULL,
  review_submitted_at TEXT NOT NULL,
  plan_session TEXT NOT NULL,
  started_at TEXT NOT NULL,
  idempotency_key TEXT
) STRICT;
`

const SYNC_FIELDS_V5 = "'column','base_sha','head_sha','pr','exec_session','review','startDate','dueDate'"

function syncStateSchema(table, fields) {
  return `
CREATE TABLE ${table} (
  task_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN
    (${fields})),
  issue_id TEXT NOT NULL,
  confirmed_value TEXT,
  pending_value TEXT,
  sent_at INTEGER,
  superseded_value TEXT,
  superseded_sent_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, field)
) STRICT;
`
}

export const SCHEMA_V5 = `${syncStateSchema('sync_state', SYNC_FIELDS_V5)}
CREATE TABLE sync_run (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  plan_session TEXT NOT NULL,
  plan_generation INTEGER NOT NULL,
  token TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`

// Existing rows receive a literal legacy marker. New inserts must supply a
// complete binding and cannot use that marker to bypass index validation.
export const SCHEMA_V6 = ['merge_intents', 'merges'].map(table => `
ALTER TABLE ${table} ADD COLUMN binding TEXT NOT NULL DEFAULT 'legacy';
CREATE TRIGGER ${table}_require_binding BEFORE INSERT ON ${table}
WHEN NEW.binding = 'legacy' OR json_valid(NEW.binding) <> 1
BEGIN
  SELECT RAISE(ABORT, 'merge binding required');
END;
`).join('')

export const SCHEMA_V7 = `
CREATE TABLE inbox_state (
  plan_key TEXT PRIMARY KEY,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  confirmed TEXT NOT NULL CHECK (json_valid(confirmed)),
  pending TEXT NOT NULL CHECK (json_valid(pending)),
  issued TEXT,
  acknowledged TEXT
) STRICT;
`

const SYNC_COLUMNS = `task_id, field, issue_id, confirmed_value, pending_value, sent_at,
  superseded_value, superseded_sent_at, last_error, updated_at`

export const SCHEMA_V8 = `
ALTER TABLE assignment_state ADD COLUMN branch TEXT;
${syncStateSchema('sync_state_v8', SYNC_FIELDS_V5 + ",'branch'")}
INSERT INTO sync_state_v8 (${SYNC_COLUMNS}) SELECT ${SYNC_COLUMNS} FROM sync_state;
DROP TABLE sync_state;
ALTER TABLE sync_state_v8 RENAME TO sync_state;
`
