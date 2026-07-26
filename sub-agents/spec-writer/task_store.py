"""
In-memory + file-based task store for spec generation tasks.

Tasks are stored in memory for fast access and persisted to disk as JSON files
in the tasks/ directory for durability across restarts.

Thread-safety: A threading.Lock protects all mutations to the shared _tasks dict
since background generation runs in a ThreadPoolExecutor while the async event
loop reads the same state concurrently.
"""

import json
import os
import threading
import time
from typing import Optional, Dict, Any

TASKS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tasks")

# In-memory cache
_tasks: Dict[str, Dict[str, Any]] = {}

# Lock for thread-safe access to _tasks and disk persistence
_lock = threading.Lock()


def _ensure_tasks_dir() -> None:
    """Ensure the tasks directory exists."""
    os.makedirs(TASKS_DIR, exist_ok=True)


def _task_file_path(task_id: str) -> str:
    """Get the file path for a task."""
    return os.path.join(TASKS_DIR, f"{task_id}.json")


def create_task(task_id: str, doc_type: str, context: str) -> Dict[str, Any]:
    """
    Create a new task with status 'pending'.

    Args:
        task_id: Unique task identifier.
        doc_type: Type of document to generate (requirements_spec, user_stories, app_design).
        context: Context information for document generation.

    Returns:
        The created task dict.
    """
    _ensure_tasks_dir()

    task = {
        "task_id": task_id,
        "doc_type": doc_type,
        "context": context,
        "status": "pending",
        "result": None,
        "error": None,
        "created_at": time.time(),
        "updated_at": time.time(),
        "completed_at": None,
    }

    with _lock:
        _tasks[task_id] = task
        _persist_task(task)
    return task


def update_task(
    task_id: str,
    status: Optional[str] = None,
    result: Optional[str] = None,
    error: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Update an existing task.

    Args:
        task_id: The task to update.
        status: New status (pending/in_progress/completed/failed).
        result: The generated document text (on completion).
        error: Error message (on failure).

    Returns:
        The updated task dict.

    Raises:
        KeyError: If task_id does not exist.
    """
    with _lock:
        task = _tasks.get(task_id)
        if task is None:
            # Try loading from disk (outside lock would race, so do inside)
            file_path = _task_file_path(task_id)
            if os.path.exists(file_path):
                with open(file_path, "r", encoding="utf-8") as f:
                    task = json.load(f)
                _tasks[task_id] = task
            else:
                raise KeyError(f"Task {task_id} not found")

        if status is not None:
            task["status"] = status
        if result is not None:
            task["result"] = result
        if error is not None:
            task["error"] = error

        task["updated_at"] = time.time()

        if status == "completed" or status == "failed":
            task["completed_at"] = time.time()

        _tasks[task_id] = task
        _persist_task(task)
    return task


def get_task(task_id: str) -> Optional[Dict[str, Any]]:
    """
    Get a task by ID. Checks memory first, then disk.

    Args:
        task_id: The task identifier.

    Returns:
        A copy of the task dict, or None if not found.
    """
    with _lock:
        # Check in-memory cache first
        if task_id in _tasks:
            return _tasks[task_id].copy()

        # Try loading from disk
        file_path = _task_file_path(task_id)
        if os.path.exists(file_path):
            with open(file_path, "r", encoding="utf-8") as f:
                task = json.load(f)
            _tasks[task_id] = task
            return task.copy()

    return None


def _persist_task(task: Dict[str, Any]) -> None:
    """Write task to disk as JSON."""
    _ensure_tasks_dir()
    file_path = _task_file_path(task["task_id"])
    with open(file_path, "w", encoding="utf-8") as f:
        json.dump(task, f, ensure_ascii=False, indent=2)
