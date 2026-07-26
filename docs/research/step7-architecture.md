# Step 7 Architecture: Async AI-DLC Spec Generation

## Overview

Step 7 introduces an asynchronous, non-blocking architecture for AI-DLC document generation. Instead of the synchronous approach in Step 6 (where Nova Sonic waits for Claude to finish generating each spec document), Step 7 dispatches generation tasks to an independent sub-agent and continues the voice conversation immediately.

This proves that long-running AI tasks (document generation taking 30-60 seconds) do not block the real-time audio interaction loop.

## Architecture Diagram

```
+-------------------+        HTTP POST /tasks         +-------------------------+
|                   | ------------------------------> |                         |
|  Nova Sonic       |   {doc_type, context, task_id}  |  Spec Writer Sub-Agent  |
|  (TypeScript)     |                                 |  (Python/FastAPI)       |
|                   | <------------------------------ |                         |
|  step7-async-     |   {status: "dispatched",        |  - Receives task        |
|  aidlc.ts         |    task_id: "xxx"}              |  - Calls Claude via     |
|                   |                                 |    Bedrock              |
|                   |        HTTP GET /tasks/{id}     |  - Stores result        |
|                   | ------------------------------> |                         |
|                   | <------------------------------ |                         |
|                   |   {status, result}              |                         |
+-------------------+                                 +-------------------------+
        |                                                        |
        | Nova Sonic streaming                                   | Claude InvokeModel
        | (bidirectional audio)                                  | (us.anthropic.claude-sonnet-4-6)
        v                                                        v
+-------------------+                                 +-------------------------+
|  Amazon Bedrock   |                                 |  Amazon Bedrock         |
|  Nova 2 Sonic     |                                 |  Claude Sonnet 4.6      |
+-------------------+                                 +-------------------------+
```

## Sequence Diagram

```
User          Nova Sonic (step7)       Sub-Agent (spec-writer)     Claude (Bedrock)
 |                  |                         |                         |
 |  [voice input]   |                         |                         |
 |----------------->|                         |                         |
 |                  |                         |                         |
 |                  |-- tool_use: generate_requirements_spec            |
 |                  |                         |                         |
 |                  |-- POST /tasks --------->|                         |
 |                  |   {doc_type, context}   |                         |
 |                  |                         |                         |
 |                  |<-- 200 OK --------------|                         |
 |                  |   {status: dispatched,  |                         |
 |                  |    task_id: abc-123}    |                         |
 |                  |                         |                         |
 |                  |-- tool_result:          |                         |
 |                  |   "dispatched"          |                         |
 |                  |                         |                         |
 |  [voice: "spec   |                         |-- InvokeModel -------->|
 |   is being       |                         |   (system prompt +     |
 |   generated..."] |                         |    context)            |
 |<-----------------|                         |                         |
 |                  |                         |<-- response ------------|
 |  [conversation   |                         |   (generated doc)      |
 |   continues]     |                         |                         |
 |----------------->|                         |-- store result          |
 |                  |                         |                         |
 |                  |-- tool_use: check_task_status                     |
 |                  |-- GET /tasks/abc-123 -->|                         |
 |                  |<-- {status: completed}--|                         |
 |                  |                         |                         |
 |                  |-- tool_use: get_task_result                       |
 |                  |-- GET /tasks/abc-123 -->|                         |
 |                  |<-- {result: "# Req..."}|                         |
 |                  |                         |                         |
 |  [voice: "Your   |                         |                         |
 |   spec is ready"]|                         |                         |
 |<-----------------|                         |                         |
```

## Component Responsibilities

### Nova Sonic Orchestrator (demo/src/step7-async-aidlc.ts)

- Manages the bidirectional audio stream with Amazon Nova 2 Sonic
- Collects user requirements through voice Q&A (9 discovery tools)
- When spec generation is requested, dispatches to sub-agent via HTTP POST
- Returns `{status: "dispatched", task_id: "..."}` as tool result immediately
- Provides `check_task_status` and `get_task_result` tools for polling
- Tracks all dispatched tasks and generates a validation summary
- Never blocks on document generation

### Spec Writer Sub-Agent (sub-agents/spec-writer/)

- Standalone FastAPI HTTP server (port 8080)
- Receives generation requests with doc_type and context
- Runs Claude document generation in a background thread
- Stores task state (pending, in_progress, completed, failed) in memory and on disk
- Provides status query and result retrieval endpoints
- Supports three document types:
  - `requirements_spec` - Functional and non-functional requirements
  - `user_stories` - User personas and stories with acceptance criteria
  - `app_design` - Architecture, components, and data flow

### Task Store (sub-agents/spec-writer/task_store.py)

- In-memory dictionary for fast lookups
- File-based persistence in `tasks/` directory (JSON per task)
- Tracks: task_id, doc_type, status, result, timestamps, errors

## How to Run the Full Demo

### Prerequisites

- Python 3.10 (via pyenv: `export PYENV_VERSION=3.10.20`)
- Node.js v22+
- AWS credentials configured (must have access to Bedrock in us-east-1)
- Models enabled in Bedrock: `amazon.nova-2-sonic-v1:0` and `us.anthropic.claude-sonnet-4-6`

### Step 1: Start the Sub-Agent

```bash
# From the repository root:
cd sub-agents/spec-writer
chmod +x start.sh
./start.sh

# Or manually:
export PYENV_VERSION=3.10.20
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8080
```

Verify it is running:

```bash
curl http://localhost:8080/health
# Expected: {"status":"healthy","service":"spec-writer","version":"1.0.0"}
```

### Step 2: Run Step 7

In a separate terminal:

```bash
cd demo
npm install
npm run step7
```

This starts the Nova Sonic streaming session. Speak to the AI to describe your project, then ask it to generate specs. The tool calls will be dispatched asynchronously to the sub-agent.

### Step 3: Observe the Async Behavior

Key things to observe:
- When a spec generation tool is called, the response is immediate (< 100ms)
- The audio conversation continues while the sub-agent generates docs in the background
- You can ask "check the status of my spec" to poll the sub-agent
- The validation summary at the end shows dispatch times vs total generation times

## Key Differences vs Step 6

| Aspect | Step 6 (Sync) | Step 7 (Async) |
|--------|---------------|----------------|
| Spec generation | Blocks audio stream for 30-60s | Returns immediately (< 100ms) |
| Claude invocation | Inline via InvokeModelCommand | Delegated to sub-agent |
| Architecture | Monolithic (single process) | Distributed (two services) |
| Tool response | Full document text | `{status: "dispatched", task_id}` |
| Result retrieval | Immediate (already computed) | Poll via check_task_status/get_task_result |
| User experience | Long silences during generation | Continuous conversation |
| Scalability | Limited by single process | Sub-agent can scale independently |
| Error handling | Inline try/catch | Task status tracks failures |
| Dependencies | bedrock-runtime (full) | bedrock-runtime (streaming only) + HTTP |
| New tools | None | check_task_status, get_task_result |

## Design Decisions

1. **HTTP for inter-service communication**: Simple, debuggable, and compatible with AgentCore's deployment model. Can be replaced with SQS or EventBridge in production.

2. **Background threads (not asyncio tasks)**: Claude's `InvokeModel` is a synchronous blocking call in the Strands SDK. Using `run_in_executor` keeps the FastAPI event loop responsive.

3. **File-based persistence**: Tasks survive server restarts. Simple enough for a demo while proving the pattern works.

4. **Port 8080**: Matches AgentCore's default port convention and is configured in step7's `SUB_AGENT_URL` constant.

5. **Polling over callbacks**: Simpler to implement and debug. Nova Sonic naturally supports periodic checking via tool calls. A production system could use WebSockets or server-sent events.

## Real-time dashboard (roadmap item 2)

Polling tells Nova Sonic when a document is ready, but it gives a human no view of what is
happening. Roadmap item 2 adds an in-process event bus, a `/ws` WebSocket stream, a
`POST /events` endpoint for workflow events published by the orchestrator, and a
dependency-free dashboard served at `http://localhost:8080/dashboard/`.

See [step8-dashboard.md](step8-dashboard.md) for the architecture, the full event schema and
the run instructions.
