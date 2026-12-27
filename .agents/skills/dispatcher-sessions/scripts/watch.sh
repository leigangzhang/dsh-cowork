#!/bin/sh
# Start event-watch.mjs detached so the dispatcher gets wakeups only through
# sc.prompt, never through a DSH "background job finished" completion notice.
# Invoke this wrapper in the foreground (it starts the watcher detached and
# returns at once). Never launch the wrapper itself as a DSH background job:
# it exits immediately and the job notice would be a second wake channel.
#
# Usage:
#   .agents/skills/dispatcher-sessions/scripts/watch.sh --session <id> [--session <id>] --dispatcher <id>
#        [--port 3080] [--ws <WS>] [--poll-ms 30000] [--timeout-minutes 240] ...
#
# All arguments are passed to .agents/skills/dispatcher-sessions/scripts/event-watch.mjs unchanged.
# The watcher's stdout/stderr go to <state-dir>/watch.log. The command returns
# immediately and prints one JSON line: {"pid": <watcher pid>, "log": <path>,
# "stateDir": <dir>}. A lock conflict exits later in the watcher (exit 5) and
# is recorded in that log; check `event-watch.mjs --status` to confirm the pid.
# Override the state directory with WATCH_STATE_DIR or DSH_WATCH_STATE_DIR, and
# the log path with WATCH_LOG.
set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../../../.." && pwd)
STATE_DIR=${WATCH_STATE_DIR:-${DSH_WATCH_STATE_DIR:-$REPO_ROOT/.dsh-cowork/orchestration/watch-state}}
LOG=${WATCH_LOG:-$STATE_DIR/watch.log}
NODE_BIN=${WATCH_NODE:-node}

mkdir -p "$STATE_DIR"
export DSH_WATCH_STATE_DIR="$STATE_DIR"

exec "$NODE_BIN" -e '
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const script = process.argv[1]
const log = process.argv[2]
const args = process.argv.slice(3)
const out = fs.openSync(log, "a", 0o600)
fs.chmodSync(log, 0o600)
const child = spawn(process.execPath, [script, ...args], {
  detached: true,
  stdio: ["ignore", out, out],
  env: process.env,
})
child.unref()
fs.closeSync(out)
process.stdout.write(JSON.stringify({
  pid: child.pid,
  log,
  stateDir: process.env.DSH_WATCH_STATE_DIR,
}) + "\n")
' "$SCRIPT_DIR/event-watch.mjs" "$LOG" "$@"
