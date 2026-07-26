# Step 8: Real-time Dashboard (Roadmap Item 2)

## Overview

Roadmap item 2 adds a real-time progress dashboard on top of the async architecture from
[Step 7](step7-architecture.md). Step 7 made document generation non-blocking, but the only
way to observe progress was polling `GET /tasks/{task_id}` from Nova Sonic. Step 8 gives a
human a live view of the same workflow: which AI-DLC stage the conversation is in, which
documents are being generated, how long each one has taken, and the generated content itself.

The dashboard is a dependency-free static page (`sub-agents/spec-writer/dashboard/`) served by
the sub-agent itself and driven by a WebSocket stream. There is no build step, no framework
and no CDN dependency, so it works offline.

## Architecture Diagram

```
+-------------------------------+
|  Nova Sonic Orchestrator      |
|  demo/src/step7-async-aidlc.ts|
|                               |
|  publishWorkflowEvent()       |
|  (fire and forget, no await)  |
+---------------+---------------+
                |
                | POST /events   {event_type, stage, detail, source}
                | POST /tasks    {doc_type, context, task_id}
                v
+---------------------------------------------------------------+
|  Spec Writer Sub-Agent (FastAPI, port 8080)                   |
|                                                               |
|   main.py                                                     |
|     POST /events ---> _record_workflow_event() (snapshot)      |
|                  ---> bus.publish("workflow_event", ...)       |
|                                                               |
|     POST /tasks  ---> task_store.create_task()                 |
|                       run_in_executor -> agent.generate_spec() |
|                                                               |
|   task_store.py                                               |
|     create_task / update_task --> listener callbacks           |
|                                    (background worker thread)  |
|                                          |                     |
|                                          v                     |
|   events.py    EventBus                                        |
|     deque(maxlen=200) history + asyncio.Queue per subscriber    |
|     publish() is thread safe via loop.call_soon_threadsafe     |
|                                          |                     |
|                                          v                     |
|     WebSocket /ws  --> snapshot, then live event envelopes      |
+---------------------------+-----------------------------------+
                            |
                            | ws://localhost:8080/ws
                            | GET /dashboard/  (StaticFiles, html=True)
                            | GET /tasks, GET /tasks/{id}
                            v
              +-------------------------------------+
              |  Browser dashboard (vanilla JS)     |
              |  stage timeline | task cards        |
              |  document preview | event log       |
              +-------------------------------------+
```

## Event Schema

Every message on `/ws` uses the same envelope:

```json
{ "type": "task_updated", "ts": 1737849601.5, "seq": 12, "data": { } }
```

- `type` - event name, see the table below
- `ts` - server side unix timestamp (float seconds)
- `seq` - monotonic sequence number from the bus, useful for ordering and gap detection
- `data` - event specific payload

### 1. `snapshot`

Sent once, immediately after the WebSocket is accepted. `seq` is always 0.

```json
{
  "type": "snapshot",
  "ts": 1737849600.0,
  "seq": 0,
  "data": {
    "tasks": [
      {
        "task_id": "a1b2c3d4-...",
        "doc_type": "requirements_spec",
        "status": "completed",
        "error": null,
        "created_at": 1737849500.0,
        "updated_at": 1737849545.2,
        "completed_at": 1737849545.2,
        "result_length": 8421,
        "context_length": 1330,
        "result_preview": "# Requirements Specification\n\n## 1. Introduction..."
      }
    ],
    "workflow": {
      "current_stage": "user_stories",
      "stage_history": [
        { "stage": "workspace_detection", "ts": 1737849480.0 },
        { "stage": "requirements_analysis", "ts": 1737849495.0 }
      ],
      "event_count": 17,
      "counters": { "stage_advance": 2, "ask_questions": 3 },
      "last_event": {
        "event_type": "stage_advance",
        "stage": "user_stories",
        "detail": { "from": "requirements_analysis", "to": "user_stories", "reason": "approved" },
        "source": "nova-sonic"
      },
      "updated_at": 1737849599.1
    },
    "events": [],
    "server": { "service": "spec-writer", "version": "1.0.0" }
  }
}
```

`events` replays up to the last 50 bus events so a reconnecting browser can rebuild the log.

### 2. `task_created`

Published when `POST /tasks` accepts a dispatch. Payload is the dashboard-safe task view
(`task_store.public_view`), identical in shape to the `tasks` entries above.

```json
{
  "type": "task_created",
  "ts": 1737849600.0,
  "seq": 1,
  "data": {
    "task_id": "a1b2c3d4-...",
    "doc_type": "user_stories",
    "status": "pending",
    "error": null,
    "created_at": 1737849600.0,
    "updated_at": 1737849600.0,
    "completed_at": null,
    "result_length": 0,
    "context_length": 1330,
    "result_preview": null
  }
}
```

### 3. `task_updated`

Published on every `task_store.update_task` call, so it fires for the `in_progress`
transition and again for the terminal state.

```json
{
  "type": "task_updated",
  "ts": 1737849601.5,
  "seq": 2,
  "data": { "task_id": "a1b2c3d4-...", "status": "in_progress", "result_length": 0, "...": "..." }
}
```

### 4. `task_completed`

Published in addition to the terminal `task_updated` when the status becomes `completed`.

```json
{
  "type": "task_completed",
  "ts": 1737849645.2,
  "seq": 4,
  "data": {
    "task_id": "a1b2c3d4-...",
    "doc_type": "user_stories",
    "status": "completed",
    "completed_at": 1737849645.2,
    "result_length": 8421,
    "result_preview": "# User Stories\n\n## Personas..."
  }
}
```

### 5. `task_failed`

Same shape, published when the status becomes `failed`. `error` holds the exception text.

```json
{
  "type": "task_failed",
  "ts": 1737849610.0,
  "seq": 4,
  "data": {
    "task_id": "a1b2c3d4-...",
    "status": "failed",
    "error": "An error occurred (ThrottlingException) when calling the InvokeModel operation",
    "result_length": 0
  }
}
```

Because the terminal transition emits both `task_updated` and `task_completed`/`task_failed`,
the browser de-duplicates by `task_id` instead of counting events.

### 6. `workflow_event`

Published by `POST /events`, which the Nova Sonic orchestrator calls through
`publishWorkflowEvent()`.

```json
{
  "type": "workflow_event",
  "ts": 1737849599.1,
  "seq": 11,
  "data": {
    "event_type": "stage_advance",
    "stage": "user_stories",
    "detail": { "from": "requirements_analysis", "to": "user_stories", "reason": "已获批准" },
    "source": "nova-sonic"
  }
}
```

`event_type` values emitted by `demo/src/step7-async-aidlc.ts`:

| `event_type` | Emitted from | `stage` | `detail` keys |
|--------------|--------------|---------|---------------|
| `user_input` | `sendTextMessage()` in the turn loop | current stage | `turn`, `text` |
| `assistant_text` | end of each turn in `run()` | current stage | `turn`, `text_length`, `preview`, `tool_calls` |
| `workspace_detection` | `workspace_detection` tool | `workspace_detection` | `project_type`, `next_stage` |
| `ask_questions` | `ask_questions` tool | normalized tool stage | `question_count`, `batch_index` |
| `record_answers` | `record_answers` tool | normalized tool stage | `answer_count`, `batch_index` |
| `spec_dispatched` | `generate_requirements_spec`, `generate_user_stories_spec`, `generate_application_design_spec` | `requirements_analysis`, `user_stories`, `application_design` | `doc_type`, `task_id`, `dispatch_success`, per-type counts |
| `stage_advance` | `advance_stage` tool | normalized target stage | `from`, `to`, `reason` |
| `approval_granted` | `request_approval` tool | normalized stage | `stage`, `summary`, `approver` |
| `state_updated` | `update_state` tool | normalized stage | `stage`, `status`, `current_stage` |
| `task_status_checked` | `check_task_status` tool | current stage | `task_id`, `status` |
| `document_pending` | `get_task_result` on an unfinished task | current stage | `task_id`, `status`, `document_length` |
| `document_retrieved` | `get_task_result` on a completed task | current stage | `task_id`, `status`, `doc_type`, `document_length`, `truncated` |
| `session_end` | end of `run()` before the validation summary | current stage | `turns`, `tool_calls`, `tasks_dispatched` |

`POST /events` returns `{"accepted": true, "seq": 11}`. A blank `event_type` is rejected with
HTTP 400, a missing one with HTTP 422.

### 7. `pong`

Reply to the client keep-alive. The browser sends the text `ping` every 25 seconds.

```json
{ "type": "pong", "ts": 1737849620.0, "seq": 0, "data": {} }
```

## How to Run

1. Start the sub-agent (serves both the API and the dashboard):

   ```bash
   cd sub-agents/spec-writer
   ./start.sh
   # or: export PYENV_VERSION=3.10.20 && uvicorn main:app --host 0.0.0.0 --port 8080
   ```

2. Open the dashboard in a browser:

   ```
   http://localhost:8080/dashboard/
   ```

   `http://localhost:8080/` redirects there. The connection indicator in the header turns
   green once the WebSocket is live.

3. Run the voice workflow in a second terminal:

   ```bash
   cd demo
   npm run step7
   ```

   Stage timeline, task cards and event log update as Nova Sonic drives the conversation.
   Click "查看文档" on a completed task card to render the generated markdown.

Without the sub-agent running, `npm run step7` still works: dispatches and dashboard events
fail silently and the validation summary reports `Events failed`.

## Design Decisions

1. **In-process event bus instead of an external broker.** The sub-agent is a single process
   and the dashboard is a debugging and demo surface, so a `deque` plus one `asyncio.Queue`
   per subscriber (`events.py`) is enough. No Redis, no SQS, no extra deployment unit. The
   bus interface (`publish`/`subscribe`) is narrow enough to swap for a broker later.

2. **Thread-safe publish.** Document generation runs in a `run_in_executor` worker thread, so
   task events originate off the event loop. `EventBus.publish()` detects that case and uses
   `loop.call_soon_threadsafe()` to fan out, which keeps `task_store` free of asyncio details.

3. **Snapshot then stream.** Every WebSocket connection starts with a full state snapshot
   (tasks, workflow state, recent events) before live events begin. A browser that reloads or
   reconnects after a network blip rebuilds the whole view without any server side session
   state. The client also refetches `GET /tasks` after a reconnect as a belt-and-braces check.

4. **Previews on the wire, full documents on demand.** Generated specs run to tens of
   thousands of characters. Event payloads carry `result_length` plus a 2000 character
   `result_preview` (`task_store.public_view`), and the raw `context` is stripped entirely.
   The full document is fetched only when a user clicks "查看文档" (`GET /tasks/{task_id}`).

5. **Drop-oldest backpressure.** Each subscriber queue is capped at 200 events; when it is
   full the oldest entry is discarded instead of blocking the publisher. One stuck browser
   tab can never stall spec generation.

6. **Fire-and-forget publishing from Nova Sonic.** `publishWorkflowEvent()` never awaits the
   `fetch` and swallows every failure into a counter. The audio stream is latency sensitive
   and the dashboard is strictly observability, so it must never add latency or throw.

7. **No frontend toolchain.** Vanilla HTML/CSS/JS served by `StaticFiles(html=True)`. No npm
   install, no bundler, no CDN, so the dashboard works on an offline machine and stays
   reviewable as plain text. Document markdown is rendered by a small local renderer that
   HTML-escapes input before applying formatting, so document text cannot inject markup.

## Related Files

| File | Role |
|------|------|
| `sub-agents/spec-writer/events.py` | In-process event bus (history, subscribers, thread-safe publish) |
| `sub-agents/spec-writer/main.py` | `/events`, `/tasks`, `/ws`, `/dashboard` mount, `/` redirect |
| `sub-agents/spec-writer/task_store.py` | Task persistence, listeners, `public_view` |
| `sub-agents/spec-writer/dashboard/` | Static dashboard (index.html, app.js, styles.css) |
| `sub-agents/spec-writer/tests/test_dashboard.py` | pytest coverage for bus, WebSocket, events, static UI |
| `demo/src/step7-async-aidlc.ts` | `publishWorkflowEvent()` and the workflow event wiring |
