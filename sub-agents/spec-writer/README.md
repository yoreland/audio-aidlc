# Spec Writer Sub-Agent

AgentCore sub-agent for spec document generation. Uses Claude (us.anthropic.claude-sonnet-4-6 via AWS Bedrock) to generate high-quality AI-DLC documents.

The **primary deployment target is Amazon Bedrock AgentCore Runtime** (a Strands
agent hosted inside a `BedrockAgentCoreApp`, backed by a DynamoDB task store).
The FastAPI HTTP API and WebSocket dashboard described further below are the
**legacy local-dev mode**, superseded by the Runtime deployment. The dashboard
files remain in the repo for local development but are not served by the Runtime.

## Document Types

- `requirements_spec` - Requirements Specification (functional + non-functional requirements)
- `user_stories` - User Stories (personas, stories with acceptance criteria)
- `app_design` - Application Design (architecture, components, services, data flow)

## Deployed on AgentCore Runtime

The runtime entrypoint is `agent_runtime.py` (`BedrockAgentCoreApp`), which
serves `/invocations` + `/ping` on `:8080` and is auto-instrumented for OTEL by
AgentCore Runtime (no manual OTEL packages are shipped in the image).

**Invocation contract** — a single synchronous JSON invocation returns the
generated Markdown document (this replaces the legacy async POST/poll model):

```json
{ "doc_type": "requirements_spec", "context": "<your project description>" }
```

returns

```json
{ "task_id": "...", "doc_type": "requirements_spec", "status": "completed", "result": "<Markdown document>", "error": null }
```

`doc_type` is one of `requirements_spec` | `user_stories` | `app_design`
(aliases: `requirements` -> `requirements_spec`, `application_design` ->
`app_design`).

**Max-output-token truncation.** A full AI-DLC document is large (a requirements
spec can run to hundreds of lines). The per-generation output cap is
`MAX_TOKENS = 32768` (well under Claude Sonnet 4.6's 128K synchronous max
output), giving a complete document ample headroom. If a document still exceeds
the cap, the runtime does **not** fail the task: it recovers the partial
document and returns `status: "completed_truncated"` with `truncated: true` and
the partial Markdown in `result` (with a human-readable note in `error`), e.g.:

```json
{ "task_id": "...", "doc_type": "requirements_spec", "status": "completed_truncated",
  "result": "<partial Markdown document>", "error": "Document reached the model's maximum output token limit (32768); ...", "truncated": true }
```

A `completed_truncated` task is terminal and reviewable — it can be approved or
rejected (and regenerated with a narrower context) exactly like a fully
`completed` task. Successful full generations return `truncated: false`.

Task lifecycle actions are also supported via an `action` field:
`{"action":"approve","task_id":"..."}`, `{"action":"reject","task_id":"...","rejection_reason":"..."}`,
and `{"action":"regenerate","task_id":"...","instructions":"..."}`.

Deploy assets live alongside this README:

- `Dockerfile` + `.dockerignore` — ARM64 (`linux/arm64`) container image.
- `scripts/deploy_agentcore.sh` — build/push to ECR + print CreateAgentRuntime.
- `scripts/iam/trust-policy.json` + `scripts/iam/permissions-policy.json` —
  execution role (CloudWatch Logs, X-Ray, Bedrock InvokeModel, ECR pull,
  DynamoDB on `specwriter-tasks`).
- `scripts/create_ddb_table.py` — provisions the `specwriter-tasks` table.

See **[MANUAL_DEPLOY.md](./MANUAL_DEPLOY.md)** for the full ordered deploy
sequence (Transaction Search enablement, table + role creation, build/push,
CreateAgentRuntime, verification invoke), where to view the OTEL trace, and
teardown for cost control.

---

## Legacy local-dev mode (FastAPI HTTP API + WebSocket dashboard)

> The sections below describe the original standalone FastAPI service. It is
> retained for local development and is **superseded by the AgentCore Runtime
> deployment** above.

## Prerequisites

- **Python 3.10** - Required by AgentCore. Install via pyenv:
  ```bash
  pyenv install 3.10.20
  ```
- **AWS credentials** - Must be configured with access to Amazon Bedrock in `us-east-1`
- **Bedrock model access** - The model `us.anthropic.claude-sonnet-4-6` must be enabled in your AWS account

## Quick Start

The easiest way to start the server:

```bash
./start.sh
```

This script handles Python version selection, dependency installation, and server startup automatically.

## Manual Setup

```bash
# Set Python 3.10
export PYENV_VERSION=3.10.20

# Install dependencies
pip install -r requirements.txt

# Start the server on port 8080 (loopback only, see Configuration below)
uvicorn main:app --host 127.0.0.1 --port 8080
```

## Configuration

| Environment variable | Default | Purpose |
|----------------------|---------|---------|
| `SPEC_WRITER_HOST` | `127.0.0.1` | Interface `start.sh` and `python main.py` bind. Loopback by default because the dashboard stream carries document previews and conversation text over plain HTTP. Set `0.0.0.0` for a container or remote access, together with a token. |
| `SPEC_WRITER_PORT` | `8080` | Listen port. Must match `SUB_AGENT_URL` in `demo/src/step7-async-aidlc.ts`. |
| `SPEC_WRITER_DASHBOARD_TOKEN` | unset | When set, `POST /events` requires the header `X-Dashboard-Token` and `WebSocket /ws` requires `?token=...`. |
| `SPEC_WRITER_ALLOWED_ORIGINS` | unset | Comma separated extra browser origins allowed to open `/ws`. Loopback origins are always allowed. |
| `SPEC_WRITER_TASKS_DIR` | `tasks/` | Where task JSON files are persisted (tests point this at a tmp dir). |

WebSocket handshakes are not covered by the same-origin policy, so `/ws` checks the `Origin`
header itself and rejects anything that is neither loopback nor allow-listed. A request with no
`Origin` (curl, the step7 orchestrator, the test client) is not a browser and is accepted.
Nothing here is a substitute for network isolation: the service speaks plain HTTP and none of
the endpoints authenticate unless `SPEC_WRITER_DASHBOARD_TOKEN` is set.

## API Endpoints

### Health Check

```
GET /health
```

Verify the server is running.

```bash
curl http://localhost:8080/health
```

**Response:**
```json
{
  "status": "healthy",
  "service": "spec-writer",
  "version": "1.0.0"
}
```

---

### Dispatch a Task

```
POST /tasks
Content-Type: application/json
```

Dispatch a spec generation task. Returns immediately with a task_id while generation proceeds in the background.

**Request body:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `doc_type` | string | yes | One of: `requirements_spec`, `user_stories`, `app_design` |
| `context` | string | yes | Context information (Q&A data from Nova Sonic) |
| `task_id` | string | no | Custom task ID. Auto-generated UUID if omitted. |

**Example:**

```bash
curl -X POST http://localhost:8080/tasks \
  -H "Content-Type: application/json" \
  -d '{
    "doc_type": "requirements_spec",
    "context": "Build a CRM system with contact management, sales pipeline tracking, and email integration. Target users are small business sales teams of 5-20 people.",
    "task_id": "my-task-001"
  }'
```

**Response (201):**
```json
{
  "task_id": "my-task-001",
  "status": "dispatched",
  "message": "Task dispatched for requirements_spec generation"
}
```

**Error response (400):**
```json
{
  "detail": "Invalid doc_type: invalid. Must be one of: ['requirements_spec', 'user_stories', 'app_design']"
}
```

---

### Check Task Status / Get Result

```
GET /tasks/{task_id}
```

Check the status of a task and retrieve the result when complete.

**Example:**

```bash
curl http://localhost:8080/tasks/my-task-001
```

**Response (in progress):**
```json
{
  "task_id": "my-task-001",
  "status": "in_progress",
  "doc_type": "requirements_spec",
  "result": null,
  "error": null,
  "created_at": 1737849600.0,
  "updated_at": 1737849601.5,
  "completed_at": null
}
```

**Response (completed):**
```json
{
  "task_id": "my-task-001",
  "status": "completed",
  "doc_type": "requirements_spec",
  "result": "# Requirements Specification\n\n## 1. Introduction\n...",
  "error": null,
  "created_at": 1737849600.0,
  "updated_at": 1737849645.2,
  "completed_at": 1737849645.2
}
```

**Response (failed):**
```json
{
  "task_id": "my-task-001",
  "status": "failed",
  "doc_type": "requirements_spec",
  "result": null,
  "error": "Bedrock throttling: rate limit exceeded",
  "created_at": 1737849600.0,
  "updated_at": 1737849605.0,
  "completed_at": null
}
```

**Error response (404):**
```json
{
  "detail": "Task my-task-999 not found"
}
```

---

### List Tasks (dashboard bootstrap)

```
GET /tasks
```

Returns a dashboard-safe summary of every known task. The raw `context` and the full document
are never included; each item carries `result_length`, `context_length` and a `result_preview`
of up to 2000 characters.

```bash
curl http://localhost:8080/tasks
```

---

### Publish a Workflow Event

```
POST /events
Content-Type: application/json
```

Used by the Nova Sonic orchestrator to report stage transitions and other workflow milestones
so the dashboard can display them in real time.

```bash
curl -X POST http://localhost:8080/events \
  -H "Content-Type: application/json" \
  -d '{"event_type":"stage_advance","stage":"user_stories","detail":{"from":"requirements_analysis"},"source":"nova-sonic"}'
```

**Response:** `{"accepted": true, "seq": 7}`. A blank `event_type` returns 400.

Limits, because every event is retained in the workflow snapshot and replayed to dashboard
clients: `event_type` and `stage` are capped at 64 characters (400 if longer), `detail` must
serialize to at most 8000 characters (413 if larger), and the per event type counters in the
snapshot are capped at 64 distinct keys with the rest folded into an `other` bucket. When
`SPEC_WRITER_DASHBOARD_TOKEN` is set the header `X-Dashboard-Token` is required (401 without).

A `session_start` event (or a `detail.session_id` that differs from the current one) clears the
workflow snapshot, so a second `npm run step7` starts from an empty stage timeline. Only
`session_start`, `workspace_detection` and `stage_advance` move the current stage; other events
carry the stage they refer to without rewinding the timeline.

---

### Event Stream

```
WebSocket /ws
```

Sends a `snapshot` message (tasks, workflow state, recent events, `last_seq`, server info) on
connect, then streams live events: `task_created`, `task_updated`, `task_completed`,
`task_failed`, `workflow_event` and `stream_gap`. Send the text `ping` to receive a `pong`
keep-alive.

`last_seq` is the highest sequence number contained in the replayed history; the server drops
queued events at or below it so an event published while the snapshot was being built is not
delivered twice. If a slow client's queue overflows the discarded events are reported as a
`stream_gap` message instead of vanishing silently.

The handshake is rejected (HTTP 403) for a non-loopback browser `Origin`, and requires
`?token=...` when `SPEC_WRITER_DASHBOARD_TOKEN` is set.

## Task Lifecycle

```
POST /tasks          GET /tasks/{id}      GET /tasks/{id}       GET /tasks/{id}
     |                    |                    |                      |
     v                    v                    v                      v
 [dispatched] -----> [in_progress] -----> [completed]           [failed]
                          |                    |                      |
                          |  (Claude called)   |  (result stored)     |  (error stored)
                          +--------------------+----------------------+
```

## Dashboard

The sub-agent serves a real-time dashboard as static files, with no build step and no external
dependencies. Start the server and open:

```
http://localhost:8080/dashboard/
```

`http://localhost:8080/` redirects there.

What it shows:

- **Connection indicator** in the header (连接中 / 已连接 / 重连中 / 已断开) plus a live event counter
- **AI-DLC stage timeline** highlighting the current stage and marking completed ones
- **Task cards** per `task_id` with a status badge, ticking elapsed time and document size
- **Document preview** rendering the generated markdown on demand (`GET /tasks/{task_id}`)
- **Event log** of the last 100 events with timestamps

The page connects to `/ws`, applies the initial snapshot, then updates incrementally. If the
connection drops it reconnects with backoff (1s, 2s, 4s, 8s, capped at 10s), replays the
snapshot and refetches `GET /tasks`; both are merged by `updated_at` and de-duplicated by `seq`,
so a reconnect never rolls a task card back to an older status and never double counts an event.
What a long disconnect can lose is event log detail: only the last 50 events are replayed and
the bus keeps at most 200, so anything older is gone. Files live in `dashboard/`
(`index.html`, `app.js`, `styles.css`).

See [docs/research/step8-dashboard.md](../../docs/research/step8-dashboard.md) for the
architecture and the full event schema.

## Integration with Step 7

This sub-agent is designed to work with `demo/src/step7-async-aidlc.ts`. Step 7 dispatches spec generation tasks via HTTP POST and polls for results, allowing the Nova Sonic audio conversation to continue without blocking.

**To run the full demo:**

1. Start this sub-agent: `./start.sh`
2. In a separate terminal: `cd demo && npm run step7`

The sub-agent listens on port 8080, which matches the `SUB_AGENT_URL` constant in step7.

## Architecture

```
Nova Sonic (TypeScript) --HTTP POST /tasks--> Spec Writer (Python/FastAPI)
                                                  |
                                                  +--> Claude (Bedrock) --> Generate Doc
                                                  |
Nova Sonic (TypeScript) --HTTP GET /tasks/{id}--> Task Store (memory + file)
```

The sub-agent runs as a standalone FastAPI service. Nova Sonic dispatches tasks via HTTP POST and polls for results via GET. Document generation happens asynchronously in background threads using `asyncio.run_in_executor`.

## Project Structure

```
sub-agents/spec-writer/
├── main.py               # FastAPI server: task dispatch, status, /events, /ws, /dashboard mount
├── agent.py              # Claude agent for spec generation with AI-DLC system prompts
├── task_store.py         # In-memory + file-based task persistence with change listeners
├── events.py             # In-process event bus (history, subscribers, thread-safe publish)
├── dashboard/            # Static real-time dashboard (index.html, app.js, styles.css)
├── tests/                # pytest suite (conftest.py, test_dashboard.py, dashboard_client_harness.mjs)
├── agentcore.yaml        # AgentCore project configuration
├── requirements.txt      # Runtime Python dependencies
├── requirements-dev.txt  # Test dependencies (pytest, httpx)
├── start.sh              # Server startup script
├── tasks/                # Directory for persisted task JSON files (auto-created)
└── README.md             # This file
```

## Development

To run in development mode with auto-reload:

```bash
export PYENV_VERSION=3.10.20
uvicorn main:app --host 127.0.0.1 --port 8080 --reload
```

To run the test suite (no AWS calls, Claude is stubbed):

```bash
export PYENV_VERSION=3.10.20
pip install -r requirements-dev.txt
python -m pytest tests/ -v
```

The tests redirect task persistence to a temporary directory via `SPEC_WRITER_TASKS_DIR`, so
they never write into `tasks/`. One case shells out to `node tests/dashboard_client_harness.mjs`,
which runs `dashboard/app.js` against stubbed browser globals to cover the client side
de-duplication, reconnect merging and stage semantics; it is skipped when node is missing.

## Troubleshooting

| Issue | Solution |
|-------|----------|
| `ModuleNotFoundError: No module named 'fastapi'` | Run `pip install -r requirements.txt` |
| `Connection refused on port 8080` | Ensure `start.sh` is running in another terminal |
| `Connection refused from another machine` | The server binds `127.0.0.1` by default; export `SPEC_WRITER_HOST=0.0.0.0` (and set `SPEC_WRITER_DASHBOARD_TOKEN`) |
| Dashboard stuck on 重连中 with HTTP 403 in the console | The browser origin is not loopback; add it to `SPEC_WRITER_ALLOWED_ORIGINS` |
| `Task stuck in in_progress` | Check AWS credentials and Bedrock model access |
| `Invalid doc_type error` | Use one of: `requirements_spec`, `user_stories`, `app_design` |
