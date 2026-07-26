"""
Pytest fixtures for the spec-writer sub-agent.

SPEC_WRITER_TASKS_DIR is pointed at a pytest tmp_path BEFORE task_store and main
are imported, so no test ever writes into sub-agents/spec-writer/tasks/.
"""

import glob
import importlib
import os
import sys

import pytest
from fastapi.testclient import TestClient

# Make the sub-agent modules importable when pytest runs from this directory
SPEC_WRITER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SPEC_WRITER_DIR not in sys.path:
    sys.path.insert(0, SPEC_WRITER_DIR)


@pytest.fixture(scope="session")
def app_modules(tmp_path_factory):
    """Import task_store/events/main with the tasks directory redirected to tmp."""
    tasks_dir = tmp_path_factory.mktemp("spec_writer_tasks")

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setenv("SPEC_WRITER_TASKS_DIR", str(tasks_dir))

    # Reload in case another import already pinned the default directory
    task_store = importlib.reload(importlib.import_module("task_store"))
    events = importlib.reload(importlib.import_module("events"))
    main = importlib.reload(importlib.import_module("main"))

    assert task_store.TASKS_DIR == str(tasks_dir)

    yield {"main": main, "task_store": task_store, "events": events}

    monkeypatch.undo()


@pytest.fixture
def spec_app(app_modules):
    """Reset task store, workflow state and event bus before each test."""
    main = app_modules["main"]
    task_store = app_modules["task_store"]
    events = app_modules["events"]

    task_store._tasks.clear()
    for path in glob.glob(os.path.join(task_store.TASKS_DIR, "*.json")):
        os.remove(path)

    events.bus.reset()

    with main._workflow_lock:
        main._workflow_state.update(
            {
                "current_stage": None,
                "stage_history": [],
                "event_count": 0,
                "counters": {},
                "last_event": None,
                "updated_at": None,
            }
        )

    return app_modules


@pytest.fixture
def main_module(spec_app):
    """The imported main module (for monkeypatching generate_spec)."""
    return spec_app["main"]


@pytest.fixture
def task_store_module(spec_app):
    """The imported task_store module."""
    return spec_app["task_store"]


@pytest.fixture
def client(spec_app):
    """TestClient with lifespan enabled so the event bus binds to the loop."""
    with TestClient(spec_app["main"].app) as test_client:
        yield test_client
