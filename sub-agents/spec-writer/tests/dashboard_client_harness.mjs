/*
 * Headless harness for dashboard/app.js.
 *
 * The dashboard is dependency free and there is no browser in CI, so this file
 * stubs the handful of browser globals app.js touches (document.getElementById,
 * WebSocket, fetch, location, timers), drives WebSocket messages through it and
 * asserts on the rendered text.
 *
 * Run via `node tests/dashboard_client_harness.mjs`; test_dashboard.py shells out
 * to it and skips when node is unavailable. Exits non-zero with a FAILURES line
 * when a behaviour regresses.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appJsPath = join(here, "..", "dashboard", "app.js");

// --- Minimal browser stubs ---

const nodes = {};
function makeNode(id) {
  return {
    id,
    textContent: "",
    innerHTML: "",
    attrs: {},
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; },
    addEventListener() {},
    querySelectorAll() { return []; },
    scrollTop: 0,
  };
}

globalThis.document = {
  getElementById(id) {
    if (!nodes[id]) nodes[id] = makeNode(id);
    return nodes[id];
  },
};
globalThis.window = { addEventListener() {} };
globalThis.location = { origin: "http://127.0.0.1:8080" };
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.setTimeout = () => 0;
globalThis.fetch = () =>
  Promise.resolve({ ok: true, json: () => Promise.resolve({ tasks: [] }) });

const sockets = [];
class FakeWebSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    sockets.push(this);
  }
  send() {}
  close() {}
}
globalThis.WebSocket = FakeWebSocket;

eval(readFileSync(appJsPath, "utf8"));

const socket = sockets[0];
if (!socket) {
  console.error("FAILURES: app.js never opened a WebSocket");
  process.exit(1);
}
socket.onopen();

const send = (message) => socket.onmessage({ data: JSON.stringify(message) });

function task(id, status, updatedAt, resultLength) {
  return {
    task_id: id,
    doc_type: "requirements_spec",
    status,
    error: null,
    created_at: 100,
    updated_at: updatedAt,
    completed_at: status === "completed" ? updatedAt : null,
    result_length: resultLength,
    context_length: 42,
    result_preview: resultLength ? "# Spec" : null,
  };
}

const replayedEvent = {
  type: "workflow_event",
  ts: 1,
  seq: 5,
  data: { event_type: "stage_advance", stage: "requirements_analysis" },
};

function snapshot(ts, taskEntry, workflow) {
  return {
    type: "snapshot",
    ts,
    seq: 0,
    data: {
      tasks: [taskEntry],
      workflow,
      events: [replayedEvent],
      last_seq: 5,
      server: { service: "spec-writer", version: "1.0.0" },
    },
  };
}

// 1. initial snapshot
send(snapshot(1, task("t1", "in_progress", 100, 0), {
  current_stage: null, stage_history: [], event_count: 0,
}));
const counterAfterSnapshot = nodes["event-counter"].textContent;

// 2. live completion, then a duplicate of the replayed event
send({ type: "task_completed", ts: 2, seq: 6, data: task("t1", "completed", 200, 8000) });
send(replayedEvent);
const counterAfterLive = nodes["event-counter"].textContent;

// 3. reconnect snapshot carrying a stale read of the same task
send(snapshot(3, task("t1", "in_progress", 100, 0), {
  current_stage: "requirements_analysis",
  stage_history: [{ stage: "requirements_analysis", ts: 1 }],
  event_count: 1,
}));
const counterAfterReconnect = nodes["event-counter"].textContent;
const cards = nodes["task-list"].innerHTML;

// 4. a state_updated naming an earlier stage must not rewind the timeline
send({ type: "workflow_event", ts: 4, seq: 7, data: { event_type: "stage_advance", stage: "user_stories" } });
send({ type: "workflow_event", ts: 5, seq: 8, data: { event_type: "state_updated", stage: "requirements_analysis" } });
const stageHint = nodes["current-stage-hint"].textContent;

// 5. a dropped-event notice is surfaced
send({ type: "stream_gap", ts: 6, seq: 0, data: { dropped: 3, dropped_total: 3 } });
const counterAfterGap = nodes["event-counter"].textContent;
const logAfterGap = nodes["event-log"].innerHTML;

// 6. a new session clears the stage timeline
send({ type: "workflow_event", ts: 7, seq: 9, data: { event_type: "session_start", stage: null } });
const stageHintAfterSessionStart = nodes["current-stage-hint"].textContent;

// 7. markdown rendering escapes document text
send({ type: "task_created", ts: 8, seq: 10, data: task("<img src=x onerror=alert(1)>", "pending", 300, 0) });
const cardsAfterInjection = nodes["task-list"].innerHTML;

const results = {
  counterAfterSnapshot,
  counterAfterLive,
  counterAfterReconnect,
  counterAfterGap,
  cardStatus: (/data-status="([a-z_]+)"/.exec(cards) || [])[1],
  viewButtonEnabled: !/disabled/.test(cards),
  stageHint,
  stageHintAfterSessionStart,
  gapLogged: /事件丢失/.test(logAfterGap),
  injectionEscaped: !/<img/.test(cardsAfterInjection),
};

const failures = [];
const expect = (condition, message) => { if (!condition) failures.push(message); };

expect(counterAfterSnapshot === "事件 1", "snapshot should count its 1 replayed event");
expect(counterAfterLive === "事件 2", "an event already seen in the snapshot must not be counted twice");
expect(counterAfterReconnect === "事件 2", "reconnect must not reset or double count the event total");
expect(results.cardStatus === "completed", "a stale snapshot must not overwrite the completed task");
expect(results.viewButtonEnabled, "a completed task card must offer the document button");
expect(/user_stories/.test(stageHint), "a state_updated for an earlier stage must not rewind the timeline");
expect(counterAfterGap === "事件 5 (丢失 3)", "dropped events must be surfaced in the header counter");
expect(results.gapLogged, "dropped events must appear in the event log");
expect(/等待事件/.test(stageHintAfterSessionStart), "session_start must clear the stage timeline");
expect(results.injectionEscaped, "task values must be HTML escaped");

console.log(JSON.stringify(results, null, 2));

if (failures.length) {
  console.error("FAILURES: " + failures.join("; "));
  process.exit(1);
}
console.log("DASHBOARD_CLIENT_OK");
