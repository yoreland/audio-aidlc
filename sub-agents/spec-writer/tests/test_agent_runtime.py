"""
Tests for the AgentCore Runtime entrypoint (agent_runtime.py).

No test performs a live Bedrock or DynamoDB call:
  * the Strands agent call is stubbed to return a fixed document, and
  * the DynamoDB task store is replaced with an in-memory fake.

Building a real BedrockModel is offline (it only constructs a boto3 client, no
network), so the read_timeout assertion runs against the genuine client.
"""

import importlib
import os
import sys
import time

import pytest

# Make the sub-agent modules importable when pytest runs from tests/.
SPEC_WRITER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SPEC_WRITER_DIR not in sys.path:
    sys.path.insert(0, SPEC_WRITER_DIR)

# A region must exist before importing agent_runtime (BedrockModel resolves one).
os.environ.setdefault("AWS_REGION", "us-east-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

import agent_runtime  # noqa: E402


STUB_DOC = "# Requirements Spec\n\nStubbed document body.\n" + ("x" * 200)


class _FakeTaskStore:
    """In-memory stand-in for dynamo_task_store with the same public API."""

    def __init__(self):
        self.tasks = {}

    def create_task(self, task_id, doc_type, context):
        now = time.time()
        task = {
            "task_id": task_id,
            "doc_type": doc_type,
            "context": context,
            "status": "pending",
            "result": None,
            "error": None,
            "created_at": now,
            "updated_at": now,
            "completed_at": None,
            "approval_status": None,
            "rejection_reason": None,
            "approved_at": None,
            "rejected_at": None,
            "truncated": False,
        }
        self.tasks[task_id] = task
        return dict(task)

    def update_task(self, task_id, status=None, result=None, error=None, truncated=None):
        task = self.tasks.get(task_id)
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
        if status in ("completed", "failed", "completed_truncated"):
            task["completed_at"] = time.time()
        return dict(task)

    def get_task(self, task_id):
        task = self.tasks.get(task_id)
        return dict(task) if task else None

    def list_tasks(self):
        return [dict(t) for t in self.tasks.values()]

    def approve_task(self, task_id):
        task = self.tasks.get(task_id)
        if task is None:
            raise KeyError(f"Task {task_id} not found")
        if task.get("status") not in ("completed", "completed_truncated"):
            raise ValueError(f"Task {task_id} is not completed")
        task["approval_status"] = "approved"
        task["approved_at"] = time.time()
        task["rejected_at"] = None
        task["rejection_reason"] = None
        return dict(task)

    def reject_task(self, task_id, reason=None):
        task = self.tasks.get(task_id)
        if task is None:
            raise KeyError(f"Task {task_id} not found")
        if task.get("status") not in ("completed", "completed_truncated"):
            raise ValueError(f"Task {task_id} is not completed")
        task["approval_status"] = "rejected"
        task["rejection_reason"] = reason
        task["rejected_at"] = time.time()
        task["approved_at"] = None
        return dict(task)


@pytest.fixture
def fake_store(monkeypatch):
    """Swap the module-level task_store for an in-memory fake."""
    store = _FakeTaskStore()
    monkeypatch.setattr(agent_runtime, "task_store", store)
    return store


@pytest.fixture
def stub_generation(monkeypatch):
    """
    Stub run_generation so no BedrockModel/Agent call happens.

    Returns the stub so a test can flip it to raise or to signal truncation.
    Default: returns a full (non-truncated) GenerationOutcome wrapping STUB_DOC.
    Set state["raises"] to an exception to simulate a hard failure, or
    state["outcome"] to a GenerationOutcome to simulate a specific result
    (e.g. a truncated partial document).
    """
    state = {"raises": None, "calls": [], "outcome": None}

    def _fake_run_generation(doc_type, context):
        state["calls"].append({"doc_type": doc_type, "context": context})
        if state["raises"] is not None:
            raise state["raises"]
        if state["outcome"] is not None:
            return state["outcome"]
        return agent_runtime.GenerationOutcome(document=STUB_DOC, truncated=False)

    monkeypatch.setattr(agent_runtime, "run_generation", _fake_run_generation)
    return state


class TestGenerate:
    def test_requirements_spec_completed(self, fake_store, stub_generation):
        result = agent_runtime.invoke(
            {"doc_type": "requirements_spec", "context": "build a CRM"}
        )
        assert result["status"] == "completed"
        assert result["doc_type"] == "requirements_spec"
        assert result["result"] == STUB_DOC
        assert result["error"] is None
        # Persisted lifecycle ended completed.
        stored = fake_store.get_task(result["task_id"])
        assert stored["status"] == "completed"
        assert stored["result"] == STUB_DOC

    def test_supplied_task_id_is_used(self, fake_store, stub_generation):
        result = agent_runtime.invoke(
            {"doc_type": "requirements_spec", "context": "x", "task_id": "fixed-id"}
        )
        assert result["task_id"] == "fixed-id"

    def test_unknown_doc_type_returns_error_without_raising(
        self, fake_store, stub_generation
    ):
        result = agent_runtime.invoke({"doc_type": "totally_bogus", "context": "x"})
        assert result["status"] == "error"
        assert result["result"] is None
        assert "Invalid doc_type" in result["error"]
        # run_generation must not have been reached for a bad doc_type.
        assert stub_generation["calls"] == []

    def test_failing_generation_records_failed(self, fake_store, stub_generation):
        stub_generation["raises"] = RuntimeError("bedrock exploded")
        result = agent_runtime.invoke(
            {"doc_type": "user_stories", "context": "x"}
        )
        assert result["status"] == "failed"
        assert result["result"] is None
        assert "bedrock exploded" in result["error"]
        stored = fake_store.get_task(result["task_id"])
        assert stored["status"] == "failed"
        assert "bedrock exploded" in stored["error"]

    def test_non_dict_payload_returns_error(self, fake_store, stub_generation):
        result = agent_runtime.invoke("not a dict")  # type: ignore[arg-type]
        assert result["status"] == "error"

    def test_truncated_generation_returns_partial_document(
        self, fake_store, stub_generation
    ):
        """
        A document that hits the max-token cap must NOT fail the task.

        It must return the recovered partial document with status
        'completed_truncated' and truncated=True, and persist it as a usable
        (truncated) result rather than result=None/status=failed.
        """
        partial = "# Requirements Spec\n\nPartial body before the cap..."
        stub_generation["outcome"] = agent_runtime.GenerationOutcome(
            document=partial, truncated=True
        )
        result = agent_runtime.invoke(
            {"doc_type": "requirements_spec", "context": "big CRM"}
        )

        assert result["status"] == "completed_truncated"
        assert result["truncated"] is True
        assert result["result"] == partial
        # error carries a human-readable note, not None, but result is still present.
        assert result["error"] is not None
        assert str(agent_runtime.MAX_TOKENS) in result["error"]

        # Persisted as a terminal, successful-with-partial task.
        stored = fake_store.get_task(result["task_id"])
        assert stored["status"] == "completed_truncated"
        assert stored["result"] == partial
        assert stored["truncated"] is True

    def test_truncated_task_is_approvable(self, fake_store, stub_generation):
        """A truncated (partial) document is still reviewable/approvable."""
        stub_generation["outcome"] = agent_runtime.GenerationOutcome(
            document="partial doc", truncated=True
        )
        gen = agent_runtime.invoke(
            {"doc_type": "requirements_spec", "context": "x"}
        )
        assert gen["status"] == "completed_truncated"

        approved = agent_runtime.invoke(
            {"action": "approve", "task_id": gen["task_id"]}
        )
        assert approved["approval_status"] == "approved"


class TestDocTypeAliases:
    def test_requirements_alias(self):
        assert agent_runtime.normalize_doc_type("requirements") == "requirements_spec"

    def test_application_design_alias(self):
        assert agent_runtime.normalize_doc_type("application_design") == "app_design"

    def test_identity_aliases(self):
        assert agent_runtime.normalize_doc_type("app_design") == "app_design"
        assert agent_runtime.normalize_doc_type("user_stories") == "user_stories"
        assert (
            agent_runtime.normalize_doc_type("requirements_spec") == "requirements_spec"
        )

    def test_unknown_alias_is_none(self):
        assert agent_runtime.normalize_doc_type("nope") is None
        assert agent_runtime.normalize_doc_type(None) is None

    def test_alias_selects_right_prompt(self, fake_store, stub_generation):
        """requirements -> requirements_spec picks the requirements prompt."""
        result = agent_runtime.invoke({"doc_type": "requirements", "context": "x"})
        assert result["doc_type"] == "requirements_spec"
        assert stub_generation["calls"][-1]["doc_type"] == "requirements_spec"


class TestActions:
    def _complete_task(self, store, doc_type="requirements_spec"):
        store.create_task("t1", doc_type, "ctx")
        store.update_task("t1", status="completed", result=STUB_DOC)

    def test_approve_round_trips(self, fake_store, stub_generation):
        self._complete_task(fake_store)
        result = agent_runtime.invoke({"action": "approve", "task_id": "t1"})
        assert result["approval_status"] == "approved"
        assert fake_store.get_task("t1")["approval_status"] == "approved"

    def test_approve_missing_task_error(self, fake_store, stub_generation):
        result = agent_runtime.invoke({"action": "approve", "task_id": "ghost"})
        assert result["status"] == "error"
        assert "not found" in result["error"]

    def test_reject_round_trips(self, fake_store, stub_generation):
        self._complete_task(fake_store)
        result = agent_runtime.invoke(
            {"action": "reject", "task_id": "t1", "rejection_reason": "needs work"}
        )
        assert result["approval_status"] == "rejected"
        assert result["rejection_reason"] == "needs work"

    def test_regenerate_builds_enhanced_context(self, fake_store, stub_generation):
        self._complete_task(fake_store)
        fake_store.reject_task("t1", reason="Add more detail")

        result = agent_runtime.invoke(
            {
                "action": "regenerate",
                "task_id": "t1",
                "instructions": "Include performance requirements",
            }
        )
        assert result["status"] == "completed"
        assert result["original_task_id"] == "t1"
        assert result["task_id"] != "t1"

        # The enhanced context handed to generation carries the boundary markers.
        regen_context = stub_generation["calls"][-1]["context"]
        assert "USER FEEDBACK" in regen_context
        assert "Add more detail" in regen_context
        assert "REVISION INSTRUCTIONS" in regen_context
        assert "Include performance requirements" in regen_context

    def test_regenerate_non_rejected_error(self, fake_store, stub_generation):
        self._complete_task(fake_store)  # completed but not rejected
        result = agent_runtime.invoke({"action": "regenerate", "task_id": "t1"})
        assert result["status"] == "error"
        assert "rejected" in result["error"]

    def test_unknown_action_error(self, fake_store, stub_generation):
        result = agent_runtime.invoke({"action": "explode", "task_id": "t1"})
        assert result["status"] == "error"
        assert "Unknown action" in result["error"]


class TestAntiTimeoutConfig:
    def test_module_constant_is_300(self):
        assert agent_runtime.READ_TIMEOUT_SECONDS == 300

    def test_build_model_applies_read_timeout(self):
        """The real BedrockModel client must carry read_timeout=300 (offline)."""
        model = agent_runtime.build_model()
        assert model.client.meta.config.read_timeout == 300
        assert model.client.meta.config.connect_timeout == 10
        # Must not raise - proves the guard passes for a correctly built model.
        agent_runtime.assert_long_read_timeout(model)

    def test_assert_long_read_timeout_detects_regression(self):
        """A model without the config trips the guard (regression protection)."""
        from strands.models import BedrockModel

        bad_model = BedrockModel(
            model_id=agent_runtime.CLAUDE_MODEL_ID,
            region_name=agent_runtime.REGION,
        )
        # strands' own default read timeout is not 300, so the guard must fire.
        if bad_model.client.meta.config.read_timeout != 300:
            with pytest.raises(RuntimeError):
                agent_runtime.assert_long_read_timeout(bad_model)


class TestRunGenerationTruncation:
    """
    Exercise the REAL run_generation() truncation path (not the stub).

    A fake Strands Agent raises MaxTokensReachedException after appending a
    partial assistant message to agent.messages - exactly the strands 1.54.0
    behavior (event_loop appends the recovered partial message, then raises).
    run_generation must recover that partial text and flag truncated=True
    instead of letting the exception bubble up as a failed task.
    """

    def _install_fake_agent(self, monkeypatch, partial_messages, raise_exc):
        """Patch build_model/assert guard/Agent so no AWS is touched."""
        from strands.types.exceptions import MaxTokensReachedException

        # build_model + the timeout guard must not touch AWS in this unit test.
        monkeypatch.setattr(agent_runtime, "build_model", lambda: object())
        monkeypatch.setattr(agent_runtime, "assert_long_read_timeout", lambda m: None)

        class _FakeAgent:
            def __init__(self, model=None, system_prompt=None):
                # Simulate strands having already appended the partial message.
                self.messages = list(partial_messages)

            def __call__(self, context):
                if raise_exc:
                    raise MaxTokensReachedException("max tokens reached")
                return "SHOULD-NOT-REACH"

        monkeypatch.setattr(agent_runtime, "Agent", _FakeAgent)

    def test_recovers_partial_text_on_max_tokens(self, monkeypatch):
        partial_text = "# Requirements Spec\n\nPartial body cut off at the cap."
        messages = [
            {"role": "user", "content": [{"text": "build a CRM"}]},
            {"role": "assistant", "content": [{"text": partial_text}]},
        ]
        self._install_fake_agent(monkeypatch, messages, raise_exc=True)

        outcome = agent_runtime.run_generation("requirements_spec", "build a CRM")

        assert outcome.truncated is True
        # The recovered document contains the partial text (with trailing newline).
        assert partial_text in outcome.document
        assert outcome.document != ""

    def test_recovers_multiblock_partial_text(self, monkeypatch):
        """Multiple text blocks in the partial message are all concatenated."""
        messages = [
            {"role": "user", "content": [{"text": "ctx"}]},
            {
                "role": "assistant",
                "content": [
                    {"text": "## Part A"},
                    {"text": "## Part B"},
                ],
            },
        ]
        self._install_fake_agent(monkeypatch, messages, raise_exc=True)

        outcome = agent_runtime.run_generation("app_design", "ctx")

        assert outcome.truncated is True
        assert "## Part A" in outcome.document
        assert "## Part B" in outcome.document

    def test_truncated_with_no_recoverable_text_degrades_to_empty(self, monkeypatch):
        """A max_tokens stop with no assistant text yields truncated + empty doc."""
        messages = [{"role": "user", "content": [{"text": "ctx"}]}]
        self._install_fake_agent(monkeypatch, messages, raise_exc=True)

        outcome = agent_runtime.run_generation("user_stories", "ctx")

        assert outcome.truncated is True
        assert outcome.document == ""

    def test_full_generation_is_not_truncated(self, monkeypatch):
        """A normal (non-max_tokens) generation returns truncated=False."""

        class _FakeResult:
            def __str__(self):
                return "# Full document\n"

        monkeypatch.setattr(agent_runtime, "build_model", lambda: object())
        monkeypatch.setattr(agent_runtime, "assert_long_read_timeout", lambda m: None)

        class _FakeAgent:
            def __init__(self, model=None, system_prompt=None):
                self.messages = []

            def __call__(self, context):
                return _FakeResult()

        monkeypatch.setattr(agent_runtime, "Agent", _FakeAgent)

        outcome = agent_runtime.run_generation("requirements_spec", "ctx")
        assert outcome.truncated is False
        assert outcome.document == "# Full document\n"


class TestMaxTokensCeiling:
    def test_max_tokens_raised_above_legacy_8192(self):
        """The output cap must exceed the old 8192 trap and stay <= Sonnet's 128K."""
        assert agent_runtime.MAX_TOKENS > 8192
        assert agent_runtime.MAX_TOKENS <= 128000

    def test_build_model_uses_the_ceiling(self):
        """The BedrockModel is constructed with MAX_TOKENS (offline check)."""
        model = agent_runtime.build_model()
        # strands BedrockModel exposes its config via get_config().
        assert model.get_config()["max_tokens"] == agent_runtime.MAX_TOKENS


class TestApp:
    def test_app_is_bedrock_agentcore_app(self):
        assert type(agent_runtime.app).__name__ == "BedrockAgentCoreApp"
