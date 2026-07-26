"""
FastAPI HTTP server for the spec-writer sub-agent.

Provides async task dispatch and status query endpoints for spec document
generation. Nova Sonic dispatches tasks via POST /tasks and polls results
via GET /tasks/{task_id}.
"""

import asyncio
import json
import os
import threading
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from agent import generate_spec
from events import bus
from task_store import (
    create_task,
    update_task,
    get_task,
    list_tasks,
    public_view,
    register_listener,
)

SERVICE_NAME = "spec-writer"
SERVICE_VERSION = "1.0.0"

# Static dashboard directory, resolved from this file so any cwd works
DASHBOARD_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dashboard")

# Number of recent bus events replayed to a freshly connected dashboard client
SNAPSHOT_EVENT_LIMIT = 50

# Number of workflow stages kept in the snapshot history
WORKFLOW_HISTORY_LIMIT = 50

# Only these event types are allowed to move the workflow's current stage forward.
# Every other event may name the stage it belongs to (a completed one, for example)
# without rewinding the dashboard timeline.
STAGE_ADVANCING_EVENT_TYPES = frozenset(
    {"session_start", "workspace_detection", "stage_advance"}
)

# Event type that starts a fresh orchestrator session and resets the snapshot
SESSION_START_EVENT_TYPE = "session_start"

# Hard limits on untrusted POST /events input
EVENT_TYPE_MAX_CHARS = 64
EVENT_STAGE_MAX_CHARS = 64
EVENT_DETAIL_MAX_CHARS = 8000
WORKFLOW_COUNTER_LIMIT = 64
COUNTER_OVERFLOW_KEY = "other"

# Optional shared secret. When set, /ws and POST /events require it
# (query parameter ?token=... on the socket, X-Dashboard-Token header on HTTP).
DASHBOARD_TOKEN = (os.environ.get("SPEC_WRITER_DASHBOARD_TOKEN") or "").strip()

# Extra browser origins allowed to open the WebSocket, comma separated.
# Loopback origins are always allowed; a request with no Origin header (curl,
# the test client, the step7 orchestrator) is not a browser and is allowed too.
EXTRA_ALLOWED_ORIGINS = frozenset(
    origin.strip()
    for origin in (os.environ.get("SPEC_WRITER_ALLOWED_ORIGINS") or "").split(",")
    if origin.strip()
)

LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"})

# Guard so the task_store listener is registered exactly once even if the
# lifespan handler runs multiple times (e.g. repeated TestClient contexts).
_listener_registered = False

# Latest AI-DLC workflow snapshot reported by the Nova Sonic orchestrator.
# Scoped to one orchestrator session: a `session_start` event (or a new
# session_id in an event detail) clears it so a second `npm run step7` never
# inherits the previous run's stage and counters.
_workflow_lock = threading.Lock()
_workflow_state: Dict[str, Any] = {
    "session_id": None,
    "current_stage": None,
    "stage_history": [],
    "event_count": 0,
    "counters": {},
    "last_event": None,
    "updated_at": None,
}


def _blank_workflow_state(session_id: Optional[str] = None) -> Dict[str, Any]:
    """A workflow snapshot with no events recorded yet."""
    return {
        "session_id": session_id,
        "current_stage": None,
        "stage_history": [],
        "event_count": 0,
        "counters": {},
        "last_event": None,
        "updated_at": None,
    }


def _workflow_snapshot() -> Dict[str, Any]:
    """Return a copy of the current workflow state."""
    with _workflow_lock:
        return {
            "session_id": _workflow_state["session_id"],
            "current_stage": _workflow_state["current_stage"],
            "stage_history": list(_workflow_state["stage_history"]),
            "event_count": _workflow_state["event_count"],
            "counters": dict(_workflow_state["counters"]),
            "last_event": _workflow_state["last_event"],
            "updated_at": _workflow_state["updated_at"],
        }


def _record_workflow_event(
    event_type: str,
    stage: Optional[str],
    detail: Optional[Dict[str, Any]],
    source: Optional[str],
) -> None:
    """
    Fold a workflow event into the module-level workflow snapshot.

    Two rules keep the timeline honest:
      * a new session (session_start, or a different session_id in the detail)
        starts from a blank snapshot instead of inheriting the previous run;
      * only STAGE_ADVANCING_EVENT_TYPES move current_stage, so a late
        state_updated or ask_questions naming an earlier stage cannot rewind it.
    """
    session_id = None
    if isinstance(detail, dict):
        candidate = detail.get("session_id")
        if isinstance(candidate, str) and candidate.strip():
            session_id = candidate.strip()[:128]

    with _workflow_lock:
        known_session = _workflow_state["session_id"]
        starts_new_session = event_type == SESSION_START_EVENT_TYPE or (
            session_id is not None
            and known_session is not None
            and session_id != known_session
        )
        if starts_new_session:
            _workflow_state.update(_blank_workflow_state(session_id or known_session))
        if session_id is not None:
            _workflow_state["session_id"] = session_id

        _workflow_state["event_count"] += 1

        counters = _workflow_state["counters"]
        if event_type in counters:
            counters[event_type] += 1
        elif len(counters) < WORKFLOW_COUNTER_LIMIT:
            counters[event_type] = 1
        else:
            # Cap the keyspace so an untrusted publisher cannot grow it forever.
            counters[COUNTER_OVERFLOW_KEY] = counters.get(COUNTER_OVERFLOW_KEY, 0) + 1

        if stage and (
            event_type in STAGE_ADVANCING_EVENT_TYPES
            or _workflow_state["current_stage"] is None
        ):
            if _workflow_state["current_stage"] != stage:
                history = _workflow_state["stage_history"]
                history.append({"stage": stage, "ts": time.time()})
                del history[:-WORKFLOW_HISTORY_LIMIT]
            _workflow_state["current_stage"] = stage

        _workflow_state["last_event"] = {
            "event_type": event_type,
            "stage": stage,
            "detail": detail,
            "source": source,
        }
        _workflow_state["updated_at"] = time.time()


def _token_ok(supplied: Optional[str]) -> bool:
    """Check a caller supplied token against SPEC_WRITER_DASHBOARD_TOKEN."""
    if not DASHBOARD_TOKEN:
        return True
    return bool(supplied) and supplied == DASHBOARD_TOKEN


def _origin_allowed(origin: Optional[str]) -> bool:
    """
    Decide whether a WebSocket handshake Origin may read the dashboard stream.

    WebSocket handshakes are not covered by the same-origin policy, so without
    this check any page the operator happens to visit could open ws://localhost/ws
    and read the snapshot (document previews plus replayed conversation events).

    A missing Origin means the caller is not a browser (curl, the test client,
    the orchestrator) and is allowed. Browser origins must be loopback or listed
    in SPEC_WRITER_ALLOWED_ORIGINS.
    """
    if not origin:
        return True
    if origin in EXTRA_ALLOWED_ORIGINS:
        return True
    host = urlsplit(origin).hostname
    return host in LOOPBACK_HOSTS


def _publish_task_event(event_kind: str, task: Dict[str, Any]) -> None:
    """
    task_store listener: turn task changes into dashboard events.

    Called from the background generation thread as well as from the event loop,
    which is why bus.publish() has to be thread-safe.
    """
    view = public_view(task)
    if event_kind == "task_created":
        bus.publish("task_created", view)
        return

    if event_kind == "task_updated":
        bus.publish("task_updated", view)
        status = task.get("status")
        if status == "completed":
            bus.publish("task_completed", view)
        elif status == "failed":
            bus.publish("task_failed", view)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Bind the event bus to the serving loop and hook the task store."""
    global _listener_registered

    bus.bind_loop(asyncio.get_running_loop())
    if not _listener_registered:
        register_listener(_publish_task_event)
        _listener_registered = True

    yield


app = FastAPI(
    title="Spec Writer Sub-Agent",
    description="AgentCore sub-agent for async spec document generation",
    version=SERVICE_VERSION,
    lifespan=lifespan,
)


# Request/Response models

class TaskRequest(BaseModel):
    """Request body for creating a spec generation task."""
    doc_type: str = Field(
        ...,
        description="Type of document: requirements_spec, user_stories, or app_design",
    )
    context: str = Field(
        ...,
        description="Context information for document generation (Q&A data from Nova Sonic)",
        max_length=100000,
    )
    task_id: Optional[str] = Field(
        default=None,
        description="Optional task ID. If not provided, one will be generated.",
    )


class TaskResponse(BaseModel):
    """Response for task creation."""
    task_id: str
    status: str
    message: str


class TaskStatusResponse(BaseModel):
    """Response for task status query."""
    task_id: str
    status: str
    doc_type: Optional[str] = None
    result: Optional[str] = None
    error: Optional[str] = None
    created_at: Optional[float] = None
    updated_at: Optional[float] = None
    completed_at: Optional[float] = None


class TaskSummary(BaseModel):
    """Dashboard-safe view of a task (no raw context, no full document)."""
    task_id: str
    doc_type: Optional[str] = None
    status: str
    error: Optional[str] = None
    created_at: Optional[float] = None
    updated_at: Optional[float] = None
    completed_at: Optional[float] = None
    result_length: int = 0
    context_length: int = 0
    result_preview: Optional[str] = None


class TaskListResponse(BaseModel):
    """Response for the task list endpoint."""
    tasks: List[TaskSummary]


class WorkflowEventRequest(BaseModel):
    """Workflow/stage event published by the Nova Sonic orchestrator."""
    event_type: str = Field(
        ...,
        description="Event name, for example stage_advance or approval_requested",
    )
    stage: Optional[str] = Field(
        default=None,
        description="AI-DLC stage the event belongs to",
    )
    detail: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Arbitrary event payload",
    )
    source: Optional[str] = Field(
        default=None,
        description="Who emitted the event, for example nova-sonic",
    )


class WorkflowEventResponse(BaseModel):
    """Response for a published workflow event."""
    accepted: bool
    seq: int


class HealthResponse(BaseModel):
    """Health check response."""
    status: str
    service: str
    version: str


# Background task runner

def _run_generation_in_background(task_id: str, doc_type: str, context: str) -> None:
    """
    Run spec generation in a background thread.

    Updates task status to in_progress, runs the agent, then updates
    to completed or failed.
    """
    try:
        update_task(task_id, status="in_progress")
        result = generate_spec(doc_type, context)
        update_task(task_id, status="completed", result=result)
    except Exception as e:
        update_task(task_id, status="failed", error=str(e))


# API Endpoints

@app.post("/tasks", response_model=TaskResponse)
async def dispatch_task(request: TaskRequest) -> TaskResponse:
    """
    Dispatch a spec generation task.

    Creates the task, starts async generation in the background, and returns
    immediately with the task_id and status='dispatched'.
    """
    task_id = request.task_id or str(uuid.uuid4())

    # Normalize doc_type (accept both step7 naming and internal naming)
    doc_type_map = {
        "requirements": "requirements_spec",
        "requirements_spec": "requirements_spec",
        "user_stories": "user_stories",
        "application_design": "app_design",
        "app_design": "app_design",
    }
    normalized_doc_type = doc_type_map.get(request.doc_type)
    if normalized_doc_type is None:
        valid_types = list(doc_type_map.keys())
        raise HTTPException(
            status_code=400,
            detail=f"Invalid doc_type: {request.doc_type}. Must be one of: {valid_types}",
        )

    # Create task in store
    create_task(task_id, normalized_doc_type, request.context)

    # Dispatch background generation
    loop = asyncio.get_running_loop()
    loop.run_in_executor(None, _run_generation_in_background, task_id, normalized_doc_type, request.context)

    return TaskResponse(
        task_id=task_id,
        status="dispatched",
        message=f"Task dispatched for {normalized_doc_type} generation",
    )


@app.get("/tasks", response_model=TaskListResponse)
async def list_all_tasks() -> TaskListResponse:
    """
    List every known task as a dashboard-safe summary.

    The raw context and the full generated document are never included; use
    GET /tasks/{task_id} to fetch a complete document.

    list_tasks() reads tasks/*.json from disk, so it runs in a worker thread and
    never blocks the event loop.
    """
    tasks = await asyncio.to_thread(list_tasks)
    return TaskListResponse(
        tasks=[TaskSummary(**public_view(task)) for task in tasks],
    )


@app.get("/tasks/{task_id}", response_model=TaskStatusResponse)
async def get_task_status(task_id: str) -> TaskStatusResponse:
    """
    Get the status and result of a spec generation task.

    Returns the current status. If completed, includes the generated document.
    If failed, includes the error message.
    """
    task = get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail=f"Task {task_id} not found")

    return TaskStatusResponse(
        task_id=task["task_id"],
        status=task["status"],
        doc_type=task.get("doc_type"),
        result=task.get("result"),
        error=task.get("error"),
        created_at=task.get("created_at"),
        updated_at=task.get("updated_at"),
        completed_at=task.get("completed_at"),
    )


@app.get("/health", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    """Health check endpoint."""
    return HealthResponse(
        status="healthy",
        service=SERVICE_NAME,
        version=SERVICE_VERSION,
    )


@app.post("/events", response_model=WorkflowEventResponse)
async def publish_workflow_event(
    request: WorkflowEventRequest,
    x_dashboard_token: Optional[str] = Header(default=None),
) -> WorkflowEventResponse:
    """
    Publish an AI-DLC workflow event so dashboard clients see it in real time.

    Used by the Nova Sonic orchestrator to report stage transitions, approvals
    and other workflow milestones.

    The payload is bounded on every axis (event_type, stage and the serialized
    detail) because the event is retained in the workflow snapshot and in up to
    HISTORY_LIMIT bus envelopes that every dashboard client replays.
    """
    if not _token_ok(x_dashboard_token):
        raise HTTPException(status_code=401, detail="Invalid or missing dashboard token")

    event_type = (request.event_type or "").strip()
    if not event_type:
        raise HTTPException(status_code=400, detail="event_type must be a non-empty string")
    if len(event_type) > EVENT_TYPE_MAX_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"event_type must be at most {EVENT_TYPE_MAX_CHARS} characters",
        )

    stage = request.stage.strip() if request.stage else None
    if stage is not None and len(stage) > EVENT_STAGE_MAX_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"stage must be at most {EVENT_STAGE_MAX_CHARS} characters",
        )

    if request.detail is not None:
        try:
            detail_size = len(json.dumps(request.detail, ensure_ascii=False))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="detail must be JSON serializable")
        if detail_size > EVENT_DETAIL_MAX_CHARS:
            raise HTTPException(
                status_code=413,
                detail=f"detail must serialize to at most {EVENT_DETAIL_MAX_CHARS} characters",
            )

    _record_workflow_event(event_type, stage, request.detail, request.source)

    event = bus.publish(
        "workflow_event",
        {
            "event_type": event_type,
            "stage": stage,
            "detail": request.detail,
            "source": request.source,
        },
    )

    return WorkflowEventResponse(accepted=True, seq=event["seq"])


async def _build_snapshot() -> Dict[str, Any]:
    """
    Build the initial state message sent to a newly connected client.

    `last_seq` is the high-water mark of the replayed history: the socket handler
    drops queued events at or below it so an event published between subscribe()
    and this read is not delivered twice.
    """
    tasks = await asyncio.to_thread(list_tasks)
    events = bus.history(limit=SNAPSHOT_EVENT_LIMIT)
    return {
        "type": "snapshot",
        "ts": time.time(),
        "seq": 0,
        "data": {
            "tasks": [public_view(task) for task in tasks],
            "workflow": _workflow_snapshot(),
            "events": events,
            "last_seq": events[-1]["seq"] if events else 0,
            "server": {"service": SERVICE_NAME, "version": SERVICE_VERSION},
        },
    }


@app.websocket("/ws")
async def dashboard_stream(websocket: WebSocket) -> None:
    """
    Real-time dashboard stream.

    Sends a full state snapshot on connect, then forwards every bus event.
    A client may send the text 'ping' at any time and gets a 'pong' event back.

    The handshake is checked before accept(): a browser Origin must be loopback
    or allow-listed, and when SPEC_WRITER_DASHBOARD_TOKEN is set the query
    parameter ?token=... must match. Otherwise the snapshot (document previews
    plus replayed conversation events) would be readable cross-origin.
    """
    if not _origin_allowed(websocket.headers.get("origin")):
        await websocket.close(code=1008, reason="Origin not allowed")
        return
    if not _token_ok(websocket.query_params.get("token")):
        await websocket.close(code=1008, reason="Invalid or missing dashboard token")
        return

    await websocket.accept()
    queue = bus.subscribe()

    receiver: Optional[asyncio.Task] = None
    getter: Optional[asyncio.Task] = None
    reported_drops = 0

    try:
        snapshot = await _build_snapshot()
        await websocket.send_json(snapshot)
        replayed_seq = snapshot["data"]["last_seq"]

        receiver = asyncio.create_task(websocket.receive_text())
        getter = asyncio.create_task(queue.get())

        while True:
            done, _pending = await asyncio.wait(
                {receiver, getter},
                return_when=asyncio.FIRST_COMPLETED,
            )

            if getter in done:
                event = getter.result()

                dropped = bus.drops(queue)
                if dropped > reported_drops:
                    # Backpressure discarded events for this client; say so instead
                    # of leaving a silent hole in the log the docs promise seq for.
                    await websocket.send_json(
                        {
                            "type": "stream_gap",
                            "ts": time.time(),
                            "seq": 0,
                            "data": {
                                "dropped": dropped - reported_drops,
                                "dropped_total": dropped,
                            },
                        }
                    )
                    reported_drops = dropped

                # Skip anything already contained in the snapshot history.
                if event.get("seq", 0) > replayed_seq:
                    await websocket.send_json(event)
                getter = asyncio.create_task(queue.get())

            if receiver in done:
                # Raises WebSocketDisconnect once the client goes away.
                message = receiver.result()
                if message and message.strip().lower() == "ping":
                    await websocket.send_json(
                        {"type": "pong", "ts": time.time(), "seq": 0, "data": {}}
                    )
                receiver = asyncio.create_task(websocket.receive_text())

    except WebSocketDisconnect:
        pass
    except RuntimeError:
        # Socket already closed by the server side; nothing left to do.
        pass
    finally:
        for task in (receiver, getter):
            if task is not None:
                task.cancel()
        bus.unsubscribe(queue)


@app.get("/", include_in_schema=False)
async def dashboard_root() -> RedirectResponse:
    """Send browsers hitting the service root to the dashboard."""
    return RedirectResponse(url="/dashboard/")


# Mounted last so the API routes above are never shadowed by static files.
app.mount(
    "/dashboard",
    StaticFiles(directory=DASHBOARD_DIR, html=True),
    name="dashboard",
)


if __name__ == "__main__":
    import uvicorn

    # Loopback by default: the dashboard stream exposes document previews and
    # conversation events over plain HTTP. Set SPEC_WRITER_HOST=0.0.0.0 (plus a
    # token) when the service has to be reachable from another host or container.
    uvicorn.run(
        app,
        host=os.environ.get("SPEC_WRITER_HOST") or "127.0.0.1",
        port=int(os.environ.get("SPEC_WRITER_PORT") or 8080),
    )
