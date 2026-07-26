"""
FastAPI HTTP server for the spec-writer sub-agent.

Provides async task dispatch and status query endpoints for spec document
generation. Nova Sonic dispatches tasks via POST /tasks and polls results
via GET /tasks/{task_id}.
"""

import asyncio
import os
import threading
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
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

# Guard so the task_store listener is registered exactly once even if the
# lifespan handler runs multiple times (e.g. repeated TestClient contexts).
_listener_registered = False

# Latest AI-DLC workflow snapshot reported by the Nova Sonic orchestrator
_workflow_lock = threading.Lock()
_workflow_state: Dict[str, Any] = {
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
    """Fold a workflow event into the module-level workflow snapshot."""
    with _workflow_lock:
        _workflow_state["event_count"] += 1
        counters = _workflow_state["counters"]
        counters[event_type] = counters.get(event_type, 0) + 1
        if stage:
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
        description="Event name, for example stage_advance or approval_granted",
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
    """
    return TaskListResponse(
        tasks=[TaskSummary(**public_view(task)) for task in list_tasks()],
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
async def publish_workflow_event(request: WorkflowEventRequest) -> WorkflowEventResponse:
    """
    Publish an AI-DLC workflow event so dashboard clients see it in real time.

    Used by the Nova Sonic orchestrator to report stage transitions, approvals
    and other workflow milestones.
    """
    event_type = (request.event_type or "").strip()
    if not event_type:
        raise HTTPException(status_code=400, detail="event_type must be a non-empty string")

    stage = request.stage.strip() if request.stage else None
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


def _build_snapshot() -> Dict[str, Any]:
    """Build the initial state message sent to a newly connected client."""
    return {
        "type": "snapshot",
        "ts": time.time(),
        "seq": 0,
        "data": {
            "tasks": [public_view(task) for task in list_tasks()],
            "workflow": _workflow_snapshot(),
            "events": bus.history(limit=SNAPSHOT_EVENT_LIMIT),
            "server": {"service": SERVICE_NAME, "version": SERVICE_VERSION},
        },
    }


@app.websocket("/ws")
async def dashboard_stream(websocket: WebSocket) -> None:
    """
    Real-time dashboard stream.

    Sends a full state snapshot on connect, then forwards every bus event.
    A client may send the text 'ping' at any time and gets a 'pong' event back.
    """
    await websocket.accept()
    queue = bus.subscribe()

    receiver: Optional[asyncio.Task] = None
    getter: Optional[asyncio.Task] = None

    try:
        await websocket.send_json(_build_snapshot())

        receiver = asyncio.create_task(websocket.receive_text())
        getter = asyncio.create_task(queue.get())

        while True:
            done, _pending = await asyncio.wait(
                {receiver, getter},
                return_when=asyncio.FIRST_COMPLETED,
            )

            if getter in done:
                await websocket.send_json(getter.result())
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
    uvicorn.run(app, host="0.0.0.0", port=8080)
