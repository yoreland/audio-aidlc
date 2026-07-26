"""
FastAPI HTTP server for the spec-writer sub-agent.

Provides async task dispatch and status query endpoints for spec document
generation. Nova Sonic dispatches tasks via POST /tasks and polls results
via GET /tasks/{task_id}.
"""

import asyncio
import uuid
from typing import Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from agent import generate_spec
from task_store import create_task, update_task, get_task

app = FastAPI(
    title="Spec Writer Sub-Agent",
    description="AgentCore sub-agent for async spec document generation",
    version="1.0.0",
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
        service="spec-writer",
        version="1.0.0",
    )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8080)
