# Spec Writer Sub-Agent

AgentCore sub-agent for async spec document generation. Receives spec generation requests via HTTP, uses Claude (us.anthropic.claude-sonnet-4-6 via AWS Bedrock) to generate high-quality AI-DLC documents, and exposes status/result query endpoints.

## Document Types

- `requirements_spec` - Requirements Specification (functional + non-functional requirements)
- `user_stories` - User Stories (personas, stories with acceptance criteria)
- `app_design` - Application Design (architecture, components, services, data flow)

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

# Start the server on port 8080
uvicorn main:app --host 0.0.0.0 --port 8080
```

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

---

### Event Stream

```
WebSocket /ws
```

Sends a `snapshot` message (tasks, workflow state, recent events, server info) on connect, then
streams live events: `task_created`, `task_updated`, `task_completed`, `task_failed` and
`workflow_event`. Send the text `ping` to receive a `pong` keep-alive.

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
connection drops it reconnects with backoff (1s, 2s, 4s, 8s, capped at 10s) and refetches
`GET /tasks`, so no state is lost. Files live in `dashboard/` (`index.html`, `app.js`,
`styles.css`).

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
├── tests/                # pytest suite (conftest.py, test_dashboard.py)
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
uvicorn main:app --host 0.0.0.0 --port 8080 --reload
```

To run the test suite (no AWS calls, Claude is stubbed):

```bash
export PYENV_VERSION=3.10.20
pip install -r requirements-dev.txt
python -m pytest tests/ -v
```

The tests redirect task persistence to a temporary directory via `SPEC_WRITER_TASKS_DIR`, so
they never write into `tasks/`.

## Troubleshooting

| Issue | Solution |
|-------|----------|
| `ModuleNotFoundError: No module named 'fastapi'` | Run `pip install -r requirements.txt` |
| `Connection refused on port 8080` | Ensure `start.sh` is running in another terminal |
| `Task stuck in in_progress` | Check AWS credentials and Bedrock model access |
| `Invalid doc_type error` | Use one of: `requirements_spec`, `user_stories`, `app_design` |
