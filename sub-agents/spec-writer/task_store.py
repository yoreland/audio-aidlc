"""
In-memory + file-based task store for spec generation tasks.

Tasks are stored in memory for fast access and persisted to disk as JSON files
in the tasks/ directory for durability across restarts.

Thread-safety: A threading.Lock protects all mutations to the shared _tasks dict
since background generation runs in a ThreadPoolExecutor while the async event
loop reads the same state concurrently.

The storage directory defaults to tasks/ next to this module and can be
overridden with the SPEC_WRITER_TASKS_DIR environment variable (used by tests so
they never write into the runtime directory).
"""

import json
import os
import threading
import time
from typing import Optional, Dict, Any, List, Callable

_DEFAULT_TASKS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tasks")
TASKS_DIR = os.environ.get("SPEC_WRITER_TASKS_DIR") or _DEFAULT_TASKS_DIR

# Maximum number of characters of a generated document exposed as a preview
PREVIEW_LIMIT = 2000

# In-memory cache
_tasks: Dict[str, Dict[str, Any]] = {}

# Lock for thread-safe access to _tasks and disk persistence
_lock = threading.Lock()

# Listeners notified after every create/update, outside the lock
_listeners: List[Callable[[str, Dict[str, Any]], None]] = []

# Parsed tasks/*.json keyed by file name, so a repeated list_tasks() (every
# dashboard connect and every reconnect refetch) does not re-read and re-parse
# documents that have not changed. Entries are validated against (mtime, size) and
# pruned to the files actually present on each scan, so the cache stays bounded by
# the directory itself.
_disk_cache: Dict[str, Dict[str, Any]] = {}
_disk_cache_lock = threading.Lock()


def register_listener(callback: Callable[[str, Dict[str, Any]], None]) -> None:
    """
    Register a callback invoked as callback(event_kind, task_snapshot).

    event_kind is 'task_created' or 'task_updated'. Callbacks run after the
    internal lock has been released and exceptions are swallowed so a broken
    listener can never break task persistence.
    """
    _listeners.append(callback)


def _notify(event_kind: str, task: Dict[str, Any]) -> None:
    """Fan a task change out to every registered listener."""
    for callback in list(_listeners):
        try:
            callback(event_kind, task)
        except Exception:
            # Listeners are best-effort; never let one break the task store.
            pass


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
        "approval_status": None,
        "rejection_reason": None,
        "approved_at": None,
        "rejected_at": None,
    }

    with _lock:
        _tasks[task_id] = task
        _persist_task(task)
        snapshot = task.copy()

    _notify("task_created", snapshot)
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
        snapshot = task.copy()

    _notify("task_updated", snapshot)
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


def list_tasks() -> List[Dict[str, Any]]:
    """
    List every known task, merging the in-memory cache with tasks/*.json on disk.

    The lock is held only long enough to copy the in-memory cache. The directory
    listing and every json.load happen outside it, so a large tasks/ directory can
    never block the generation worker's update_task(). Callers on the asyncio event
    loop should still hand this to a thread (asyncio.to_thread) because the disk
    reads themselves are blocking.

    Returns:
        Copies of the task dicts sorted by created_at ascending.
    """
    with _lock:
        merged: Dict[str, Dict[str, Any]] = {
            task_id: task.copy() for task_id, task in _tasks.items()
        }

    try:
        file_names = os.listdir(TASKS_DIR) if os.path.isdir(TASKS_DIR) else []
    except OSError:
        file_names = []

    seen_files = set()

    for file_name in file_names:
        if not file_name.endswith(".json"):
            continue
        seen_files.add(file_name)
        task_id = file_name[: -len(".json")]
        if task_id in merged:
            continue
        task = _load_task_file(file_name)
        if isinstance(task, dict) and task.get("task_id"):
            merged.setdefault(task["task_id"], task.copy())

    with _disk_cache_lock:
        for stale in [name for name in _disk_cache if name not in seen_files]:
            del _disk_cache[stale]

    return sorted(merged.values(), key=lambda t: t.get("created_at") or 0)


def _load_task_file(file_name: str) -> Optional[Dict[str, Any]]:
    """
    Read and parse one tasks/*.json, reusing the cached parse when it is unchanged.

    Returns None for a missing, unreadable or corrupted file so a partially written
    task can never break the listing.
    """
    path = os.path.join(TASKS_DIR, file_name)
    try:
        stat = os.stat(path)
    except OSError:
        return None

    fingerprint = (stat.st_mtime_ns, stat.st_size)
    with _disk_cache_lock:
        cached = _disk_cache.get(file_name)
        if cached is not None and cached["fingerprint"] == fingerprint:
            return cached["task"]

    try:
        with open(path, "r", encoding="utf-8") as f:
            task = json.load(f)
    except (OSError, ValueError):
        # Ignore partially written or corrupted files
        return None

    if not isinstance(task, dict) or not task.get("task_id"):
        return None

    with _disk_cache_lock:
        _disk_cache[file_name] = {"fingerprint": fingerprint, "task": task}
    return task


def approve_task(task_id: str) -> Dict[str, Any]:
    """
    Mark a task as approved.

    Args:
        task_id: The task to approve.

    Returns:
        The updated task dict.

    Raises:
        KeyError: If task_id does not exist.
        ValueError: If task is not in a completed state.
    """
    with _lock:
        task = _tasks.get(task_id)
        if task is None:
            file_path = _task_file_path(task_id)
            if os.path.exists(file_path):
                with open(file_path, "r", encoding="utf-8") as f:
                    task = json.load(f)
                _tasks[task_id] = task
            else:
                raise KeyError(f"Task {task_id} not found")

        if task.get("status") != "completed":
            raise ValueError(f"Task {task_id} is not completed (status={task.get('status')})")

        task["approval_status"] = "approved"
        task["approved_at"] = time.time()
        task["rejected_at"] = None
        task["rejection_reason"] = None
        task["updated_at"] = time.time()

        _tasks[task_id] = task
        _persist_task(task)
        snapshot = task.copy()

    _notify("task_approval_updated", snapshot)
    return task


def reject_task(task_id: str, reason: Optional[str] = None) -> Dict[str, Any]:
    """
    Mark a task as rejected with an optional rejection reason.

    Args:
        task_id: The task to reject.
        reason: Optional reason for rejection.

    Returns:
        The updated task dict.

    Raises:
        KeyError: If task_id does not exist.
        ValueError: If task is not in a completed state.
    """
    with _lock:
        task = _tasks.get(task_id)
        if task is None:
            file_path = _task_file_path(task_id)
            if os.path.exists(file_path):
                with open(file_path, "r", encoding="utf-8") as f:
                    task = json.load(f)
                _tasks[task_id] = task
            else:
                raise KeyError(f"Task {task_id} not found")

        if task.get("status") != "completed":
            raise ValueError(f"Task {task_id} is not completed (status={task.get('status')})")

        task["approval_status"] = "rejected"
        task["rejection_reason"] = reason
        task["rejected_at"] = time.time()
        task["approved_at"] = None
        task["updated_at"] = time.time()

        _tasks[task_id] = task
        _persist_task(task)
        snapshot = task.copy()

    _notify("task_approval_updated", snapshot)
    return task


def public_view(task: Dict[str, Any]) -> Dict[str, Any]:
    """
    Build a dashboard-safe view of a task.

    Strips the potentially huge `context` input and the full `result` document,
    exposing only their lengths plus a short preview of the result.
    """
    result = task.get("result")
    context = task.get("context")

    return {
        "task_id": task.get("task_id"),
        "doc_type": task.get("doc_type"),
        "status": task.get("status"),
        "error": task.get("error"),
        "created_at": task.get("created_at"),
        "updated_at": task.get("updated_at"),
        "completed_at": task.get("completed_at"),
        "approval_status": task.get("approval_status"),
        "rejection_reason": task.get("rejection_reason"),
        "result_length": len(result) if result else 0,
        "context_length": len(context) if context else 0,
        "result_preview": result[:PREVIEW_LIMIT] if result else None,
    }


def _persist_task(task: Dict[str, Any]) -> None:
    """Write task to disk as JSON."""
    _ensure_tasks_dir()
    file_path = _task_file_path(task["task_id"])
    with open(file_path, "w", encoding="utf-8") as f:
        json.dump(task, f, ensure_ascii=False, indent=2)
