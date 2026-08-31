"""
DynamoDB-backed task store for spec generation tasks.

This is a drop-in replacement for the file-based ``task_store`` module. It
mirrors the same public API and task field shape so callers (the runtime
entrypoint, approval flow and tests) do not have to change semantics:

    create_task, update_task, get_task, list_tasks,
    approve_task, reject_task, public_view, register_listener, _notify

Design (confirmed decision: persistence externalized to DynamoDB):
    * Single table, partition key ``task_id`` (String), NO sort key.
    * On-demand (PAY_PER_REQUEST) billing.
    * The full task item is stored with every field the file store used.

Status values: pending / in_progress / completed / failed, plus
``completed_truncated`` for a document that hit the model's max-output-token cap
and was recovered as a usable partial. A truncated task is a TERMINAL, SUCCESSFUL
state: it carries a real (partial) document, sets completed_at, and can be
approved/rejected just like a fully completed task.

Timestamps keep epoch-float semantics via ``time.time()`` to match the existing
fields. DynamoDB has no float type, so numeric values are stored as ``Decimal``
(a boto3 requirement) and converted back to ``float`` on read, so callers see the
exact same shape they got from the file store.

The boto3 client/resource is created lazily so importing this module never
requires AWS credentials or network access.
"""

import decimal
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional

# Table name and region resolve from the environment, matching the deploy target.
DEFAULT_TABLE_NAME = "specwriter-tasks"
DEFAULT_REGION = "us-east-1"

TABLE_NAME = os.environ.get("SPEC_WRITER_DDB_TABLE") or DEFAULT_TABLE_NAME
REGION = (
    os.environ.get("AWS_REGION")
    or os.environ.get("AWS_DEFAULT_REGION")
    or DEFAULT_REGION
)

# Maximum number of characters of a generated document exposed as a preview.
PREVIEW_LIMIT = 2000

# Terminal statuses that stamp completed_at. ``completed_truncated`` is included
# because a truncated task is still a finished generation carrying a document.
_TERMINAL_STATUSES = ("completed", "failed", "completed_truncated")

# Statuses from which a task may be approved or rejected. Both a full document
# and a recovered partial (truncated) document are reviewable.
_APPROVABLE_STATUSES = ("completed", "completed_truncated")

# Lazily-created boto3 resource/table so import never touches AWS.
_resource = None
_table = None
_client_lock = threading.Lock()

# Listeners notified after every create/update. Under AgentCore Runtime the
# WebSocket dashboard is dropped, so these are best-effort no-ops in practice,
# but the API is preserved so main.py/tests still import cleanly.
_listeners: List[Callable[[str, Dict[str, Any]], None]] = []


def register_listener(callback: Callable[[str, Dict[str, Any]], None]) -> None:
    """
    Register a callback invoked as callback(event_kind, task_snapshot).

    event_kind is 'task_created', 'task_updated' or 'task_approval_updated'.
    Exceptions raised by a listener are swallowed so a broken listener can never
    break task persistence.
    """
    _listeners.append(callback)


def _notify(event_kind: str, task: Dict[str, Any]) -> None:
    """Fan a task change out to every registered listener (best-effort)."""
    for callback in list(_listeners):
        try:
            callback(event_kind, task)
        except Exception:
            # Listeners are best-effort; never let one break the task store.
            pass


def _get_table():
    """
    Return the boto3 DynamoDB Table resource, creating it on first use.

    The resource is cached so repeated calls are cheap. Creation is guarded by a
    lock so concurrent workers do not race to build two clients.
    """
    global _resource, _table
    if _table is not None:
        return _table
    with _client_lock:
        if _table is None:
            import boto3  # imported lazily so module import needs no AWS

            _resource = boto3.resource("dynamodb", region_name=REGION)
            _table = _resource.Table(TABLE_NAME)
    return _table


def _to_decimal(value: Any) -> Any:
    """Convert Python floats to Decimal for DynamoDB storage."""
    if isinstance(value, float):
        # str() keeps the shortest round-trippable representation.
        return decimal.Decimal(str(value))
    return value


def _from_dynamo(value: Any) -> Any:
    """Recursively convert DynamoDB Decimals back to int/float for callers."""
    if isinstance(value, decimal.Decimal):
        # Preserve integers as int, everything else as float, matching the
        # epoch-float semantics of the file store.
        if value % 1 == 0:
            return int(value)
        return float(value)
    if isinstance(value, list):
        return [_from_dynamo(v) for v in value]
    if isinstance(value, dict):
        return {k: _from_dynamo(v) for k, v in value.items()}
    return value


# Canonical field order/shape of a task, so read-back always yields every key
# even if an older item is missing one.
_TASK_FIELDS = (
    "task_id",
    "doc_type",
    "context",
    "status",
    "result",
    "error",
    "created_at",
    "updated_at",
    "completed_at",
    "approval_status",
    "rejection_reason",
    "approved_at",
    "rejected_at",
    "truncated",
)


def _normalize(item: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Convert a raw DynamoDB item into the canonical task dict callers expect."""
    if item is None:
        return None
    converted = _from_dynamo(item)
    task: Dict[str, Any] = {field: converted.get(field) for field in _TASK_FIELDS}
    # Carry over any extra fields that might have been added out of band.
    for key, value in converted.items():
        if key not in task:
            task[key] = value
    return task


def _put(task: Dict[str, Any]) -> None:
    """Persist a full task item to DynamoDB, converting floats to Decimal."""
    item = {key: _to_decimal(value) for key, value in task.items()}
    _get_table().put_item(Item=item)


def _read(task_id: str) -> Optional[Dict[str, Any]]:
    """Fetch and normalize a single item, or return None if absent."""
    response = _get_table().get_item(Key={"task_id": task_id})
    return _normalize(response.get("Item"))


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
        "truncated": False,
    }

    _put(task)
    _notify("task_created", task.copy())
    return task


def update_task(
    task_id: str,
    status: Optional[str] = None,
    result: Optional[str] = None,
    error: Optional[str] = None,
    truncated: Optional[bool] = None,
) -> Dict[str, Any]:
    """
    Update an existing task.

    Args:
        task_id: The task to update.
        status: New status (pending/in_progress/completed/failed/completed_truncated).
        result: The generated document text (on completion, full or partial).
        error: Error message (on failure).
        truncated: Whether the stored document is a recovered partial (max_tokens).

    Returns:
        The updated task dict.

    Raises:
        KeyError: If task_id does not exist.
    """
    task = _read(task_id)
    if task is None:
        raise KeyError(f"Task {task_id} not found")

    if status is not None:
        task["status"] = status
    if result is not None:
        task["result"] = result
    if error is not None:
        task["error"] = error
    if truncated is not None:
        task["truncated"] = truncated

    task["updated_at"] = time.time()

    if status in _TERMINAL_STATUSES:
        task["completed_at"] = time.time()

    _put(task)
    _notify("task_updated", task.copy())
    return task


def get_task(task_id: str) -> Optional[Dict[str, Any]]:
    """
    Get a task by ID.

    Args:
        task_id: The task identifier.

    Returns:
        The task dict, or None if not found.
    """
    return _read(task_id)


def list_tasks() -> List[Dict[str, Any]]:
    """
    List every known task by scanning the table.

    Scan is acceptable at dashboard scale. Results are sorted by created_at
    ascending in Python to match the file store's ordering.

    Returns:
        Task dicts sorted by created_at ascending.
    """
    table = _get_table()
    items: List[Dict[str, Any]] = []
    response = table.scan()
    items.extend(response.get("Items", []))
    while "LastEvaluatedKey" in response:
        response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
        items.extend(response.get("Items", []))

    tasks = [_normalize(item) for item in items]
    return sorted(tasks, key=lambda t: t.get("created_at") or 0)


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
    task = _read(task_id)
    if task is None:
        raise KeyError(f"Task {task_id} not found")

    if task.get("status") not in _APPROVABLE_STATUSES:
        raise ValueError(f"Task {task_id} is not completed (status={task.get('status')})")

    task["approval_status"] = "approved"
    task["approved_at"] = time.time()
    task["rejected_at"] = None
    task["rejection_reason"] = None
    task["updated_at"] = time.time()

    _put(task)
    _notify("task_approval_updated", task.copy())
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
    task = _read(task_id)
    if task is None:
        raise KeyError(f"Task {task_id} not found")

    if task.get("status") not in _APPROVABLE_STATUSES:
        raise ValueError(f"Task {task_id} is not completed (status={task.get('status')})")

    task["approval_status"] = "rejected"
    task["rejection_reason"] = reason
    task["rejected_at"] = time.time()
    task["approved_at"] = None
    task["updated_at"] = time.time()

    _put(task)
    _notify("task_approval_updated", task.copy())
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
        "truncated": bool(task.get("truncated")),
        "result_length": len(result) if result else 0,
        "context_length": len(context) if context else 0,
        "result_preview": result[:PREVIEW_LIMIT] if result else None,
    }


def create_table():
    """
    Create the DynamoDB table if it does not already exist (idempotent).

    Partition key ``task_id`` (String), no sort key, PAY_PER_REQUEST billing.
    Waits until the table is ACTIVE. A ResourceInUseException (table already
    exists) is treated as success.

    Returns:
        The boto3 Table resource.
    """
    import boto3
    from botocore.exceptions import ClientError

    resource = boto3.resource("dynamodb", region_name=REGION)
    try:
        table = resource.create_table(
            TableName=TABLE_NAME,
            KeySchema=[{"AttributeName": "task_id", "KeyType": "HASH"}],
            AttributeDefinitions=[
                {"AttributeName": "task_id", "AttributeType": "S"}
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        table.wait_until_exists()
        return table
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ResourceInUseException":
            # Table already exists - idempotent success.
            return resource.Table(TABLE_NAME)
        raise
