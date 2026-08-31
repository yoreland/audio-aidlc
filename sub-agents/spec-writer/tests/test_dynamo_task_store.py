"""
Unit tests for the DynamoDB-backed task store.

These run entirely against a moto-mocked DynamoDB table, so no live AWS
credentials or network access are needed. moto intercepts the boto3 client the
module creates lazily, and the module's own create_table() provisions the mock
table with the same schema used in production (PK task_id S, PAY_PER_REQUEST).
"""

import importlib
import os
import sys

import pytest

# Make the sub-agent modules importable when pytest runs from this directory.
SPEC_WRITER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SPEC_WRITER_DIR not in sys.path:
    sys.path.insert(0, SPEC_WRITER_DIR)

moto = pytest.importorskip("moto")
from moto import mock_aws  # noqa: E402


@pytest.fixture
def store(monkeypatch):
    """
    Fresh dynamo_task_store bound to a moto-mocked table for each test.

    The module is reloaded so its lazy client/table cache is reset, then the
    mock table is created via the module's own create_table() helper.
    """
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "testing")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    monkeypatch.setenv("SPEC_WRITER_DDB_TABLE", "specwriter-tasks-test")

    with mock_aws():
        module = importlib.reload(importlib.import_module("dynamo_task_store"))
        module.create_table()
        yield module


def test_import_does_not_require_aws(monkeypatch):
    """Importing the module must not create a boto3 client or touch AWS."""
    monkeypatch.delenv("AWS_ACCESS_KEY_ID", raising=False)
    monkeypatch.delenv("AWS_SECRET_ACCESS_KEY", raising=False)
    module = importlib.reload(importlib.import_module("dynamo_task_store"))
    assert module._table is None
    assert module._resource is None
    # Public API is present with the expected callables.
    for name in (
        "create_task",
        "update_task",
        "get_task",
        "list_tasks",
        "approve_task",
        "reject_task",
        "public_view",
        "register_listener",
        "_notify",
    ):
        assert callable(getattr(module, name))


def test_create_get_roundtrip(store):
    created = store.create_task("t1", "requirements_spec", "some context")
    assert created["status"] == "pending"

    fetched = store.get_task("t1")
    assert fetched is not None
    assert fetched["task_id"] == "t1"
    assert fetched["doc_type"] == "requirements_spec"
    assert fetched["context"] == "some context"
    assert fetched["status"] == "pending"
    assert fetched["result"] is None
    assert fetched["error"] is None
    assert fetched["completed_at"] is None
    assert fetched["approval_status"] is None
    # Timestamps survive the round-trip as floats, not Decimal.
    assert isinstance(fetched["created_at"], float)
    assert isinstance(fetched["updated_at"], float)


def test_update_in_progress_then_completed_sets_completed_at(store):
    store.create_task("t2", "user_stories", "ctx")

    in_progress = store.update_task("t2", status="in_progress")
    assert in_progress["status"] == "in_progress"
    assert in_progress["completed_at"] is None

    completed = store.update_task("t2", status="completed", result="# Doc\nbody")
    assert completed["status"] == "completed"
    assert completed["result"] == "# Doc\nbody"
    assert completed["completed_at"] is not None
    assert isinstance(completed["completed_at"], float)

    reread = store.get_task("t2")
    assert reread["status"] == "completed"
    assert reread["completed_at"] is not None


def test_update_failed_sets_completed_at(store):
    store.create_task("t2f", "app_design", "ctx")
    failed = store.update_task("t2f", status="failed", error="boom")
    assert failed["status"] == "failed"
    assert failed["error"] == "boom"
    assert failed["completed_at"] is not None


def test_update_missing_raises_keyerror(store):
    with pytest.raises(KeyError):
        store.update_task("nope", status="completed")


def test_list_tasks_ordered_by_created_at(store):
    import time

    store.create_task("early", "requirements_spec", "a")
    time.sleep(0.01)
    store.create_task("middle", "user_stories", "b")
    time.sleep(0.01)
    store.create_task("late", "app_design", "c")

    tasks = store.list_tasks()
    ids = [t["task_id"] for t in tasks]
    assert ids == ["early", "middle", "late"]


def test_approve_task_on_completed(store):
    store.create_task("ap", "requirements_spec", "ctx")
    store.update_task("ap", status="completed", result="doc")

    approved = store.approve_task("ap")
    assert approved["approval_status"] == "approved"
    assert approved["approved_at"] is not None
    assert approved["rejected_at"] is None
    assert approved["rejection_reason"] is None

    reread = store.get_task("ap")
    assert reread["approval_status"] == "approved"


def test_approve_task_on_non_completed_raises_valueerror(store):
    store.create_task("np", "requirements_spec", "ctx")
    store.update_task("np", status="in_progress")
    with pytest.raises(ValueError):
        store.approve_task("np")


def test_reject_task_with_reason(store):
    store.create_task("rj", "user_stories", "ctx")
    store.update_task("rj", status="completed", result="doc")

    rejected = store.reject_task("rj", reason="needs more detail")
    assert rejected["approval_status"] == "rejected"
    assert rejected["rejection_reason"] == "needs more detail"
    assert rejected["rejected_at"] is not None
    assert rejected["approved_at"] is None

    reread = store.get_task("rj")
    assert reread["approval_status"] == "rejected"
    assert reread["rejection_reason"] == "needs more detail"


def test_reject_task_on_non_completed_raises_valueerror(store):
    store.create_task("rjn", "user_stories", "ctx")
    with pytest.raises(ValueError):
        store.reject_task("rjn", reason="too soon")


def test_get_missing_returns_none(store):
    assert store.get_task("does-not-exist") is None


def test_public_view_strips_context_and_result(store):
    result_text = "X" * 3000
    task = store.create_task("pv", "requirements_spec", "some long context here")
    task = store.update_task("pv", status="completed", result=result_text)

    view = store.public_view(task)
    # context and full result are not exposed.
    assert "context" not in view
    assert "result" not in view
    # Lengths and a bounded preview are.
    assert view["context_length"] == len("some long context here")
    assert view["result_length"] == 3000
    assert view["result_preview"] == result_text[: store.PREVIEW_LIMIT]
    assert len(view["result_preview"]) == store.PREVIEW_LIMIT
    assert view["task_id"] == "pv"
    assert view["status"] == "completed"


def test_create_task_defaults_truncated_false(store):
    created = store.create_task("tr0", "requirements_spec", "ctx")
    assert created["truncated"] is False
    assert store.get_task("tr0")["truncated"] is False


def test_update_completed_truncated_sets_completed_at_and_flag(store):
    store.create_task("tr1", "requirements_spec", "ctx")
    updated = store.update_task(
        "tr1",
        status="completed_truncated",
        result="partial doc",
        error="hit max tokens",
        truncated=True,
    )
    assert updated["status"] == "completed_truncated"
    assert updated["result"] == "partial doc"
    assert updated["truncated"] is True
    # completed_truncated is a terminal state, so completed_at is stamped.
    assert updated["completed_at"] is not None

    reread = store.get_task("tr1")
    assert reread["status"] == "completed_truncated"
    assert reread["truncated"] is True
    assert reread["completed_at"] is not None


def test_truncated_task_can_be_approved(store):
    store.create_task("tr2", "user_stories", "ctx")
    store.update_task("tr2", status="completed_truncated", result="partial", truncated=True)
    approved = store.approve_task("tr2")
    assert approved["approval_status"] == "approved"


def test_truncated_task_can_be_rejected(store):
    store.create_task("tr3", "app_design", "ctx")
    store.update_task("tr3", status="completed_truncated", result="partial", truncated=True)
    rejected = store.reject_task("tr3", reason="need full doc")
    assert rejected["approval_status"] == "rejected"
    assert rejected["rejection_reason"] == "need full doc"


def test_public_view_exposes_truncated_flag(store):
    task = store.create_task("tr4", "requirements_spec", "ctx")
    task = store.update_task(
        "tr4", status="completed_truncated", result="partial doc", truncated=True
    )
    view = store.public_view(task)
    assert view["truncated"] is True
    assert view["status"] == "completed_truncated"


def test_notify_listener_is_best_effort(store):
    events = []

    def good(kind, task):
        events.append((kind, task["task_id"]))

    def bad(kind, task):
        raise RuntimeError("listener explode")

    store.register_listener(good)
    store.register_listener(bad)

    store.create_task("lst", "app_design", "ctx")
    # The good listener fired; the bad one did not break persistence.
    assert ("task_created", "lst") in events
    assert store.get_task("lst") is not None
