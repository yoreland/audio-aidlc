# Spec Writer Sub-Agent

AgentCore sub-agent for async spec document generation. Receives spec generation requests via HTTP, uses Claude (us.anthropic.claude-sonnet-4-6 via AWS Bedrock) to generate high-quality AI-DLC documents, and exposes status/result query endpoints.

## Document Types

- `requirements_spec` - Requirements Specification (functional + non-functional requirements)
- `user_stories` - User Stories (personas, stories with acceptance criteria)
- `app_design` - Application Design (architecture, components, services, data flow)

## Setup

```bash
# Use Python 3.10
export PYENV_VERSION=3.10.20

# Install dependencies
pip install -r requirements.txt
```

## Running

```bash
# Start the HTTP server on port 8001
python main.py
```

## API Endpoints

### POST /tasks

Dispatch a spec generation task. Returns immediately with task_id.

**Request:**
```json
{
  "doc_type": "requirements_spec",
  "context": "Build a CRM system with contact management, sales pipeline...",
  "task_id": "optional-custom-id"
}
```

**Response:**
```json
{
  "task_id": "uuid-or-custom-id",
  "status": "dispatched",
  "message": "Task dispatched for requirements_spec generation"
}
```

### GET /tasks/{task_id}

Check task status and retrieve the result.

**Response (in progress):**
```json
{
  "task_id": "...",
  "status": "in_progress",
  "doc_type": "requirements_spec",
  "result": null
}
```

**Response (completed):**
```json
{
  "task_id": "...",
  "status": "completed",
  "doc_type": "requirements_spec",
  "result": "# Requirements Specification\n\n..."
}
```

### GET /health

Health check endpoint.

**Response:**
```json
{
  "status": "healthy",
  "service": "spec-writer",
  "version": "1.0.0"
}
```

## Architecture

```
Nova Sonic (TypeScript) --HTTP POST--> Spec Writer (Python/FastAPI)
                                          |
                                          +--> Claude (Bedrock) --> Generate Doc
                                          |
                                          +--> Task Store (memory + file)
```

The sub-agent runs as a standalone FastAPI service. Nova Sonic dispatches tasks
via HTTP POST and polls for results via GET. Document generation happens
asynchronously in background threads.

## Project Structure

- `main.py` - FastAPI HTTP server with task dispatch and status endpoints
- `agent.py` - Claude agent for spec generation with AI-DLC system prompts
- `task_store.py` - In-memory + file-based task persistence
- `agentcore.yaml` - AgentCore project configuration
- `requirements.txt` - Python dependencies
- `tasks/` - Directory for persisted task JSON files
