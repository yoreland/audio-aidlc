"""
Strands agent module for spec document generation.

Uses Claude (us.anthropic.claude-sonnet-4-6) via AWS Bedrock to generate
requirements specs, user stories, and application design documents following
the AI-DLC standard.
"""

import json
import os
import boto3
from botocore.config import Config
from typing import Optional

# AWS Bedrock configuration
REGION = os.getenv("AWS_REGION") or os.getenv("AWS_DEFAULT_REGION") or "us-east-1"
CLAUDE_MODEL_ID = "us.anthropic.claude-sonnet-4-6"

# A full spec document is up to 8192 output tokens, which regularly takes several
# minutes. botocore's default 60s read timeout aborts such a call mid-flight and
# then retries it, so generation would fail (or silently duplicate work) under any
# realistic load. Streaming keeps data flowing so the read timeout applies per
# chunk rather than to the whole generation, and the explicit timeouts below give
# the first chunk room to arrive.
BEDROCK_CLIENT_CONFIG = Config(
    connect_timeout=10,
    read_timeout=300,
    retries={"max_attempts": 3, "mode": "standard"},
)

# System prompts ported from step6-hybrid-aidlc.ts

CLAUDE_SYSTEM_REQUIREMENTS = """You are an expert software requirements analyst following the AI-DLC (AI-Driven Development Life Cycle) standard.

Generate a comprehensive Requirements Specification document in Markdown format. Follow these rules strictly:

## Document Structure

1. **Intent Analysis** section:
   - Request Type: (New Project / Enhancement / Bug Fix)
   - Scope Estimate: (Module-level / System-wide / Cross-system)
   - Complexity Assessment: (Simple / Moderate / Complex)

2. **Functional Requirements** section:
   - Each requirement must have: ID (FR-001 format), Title, Detailed Description (2-3 sentences minimum), Priority (Critical/High/Medium/Low), Rationale (why needed), Acceptance Criteria (Given/When/Then format)
   - Group by feature area
   - Minimum 8-10 functional requirements for a CRM system

3. **Non-Functional Requirements** section:
   - Each requirement must have: ID (NFR-001 format), Category (Performance/Security/Scalability/Reliability/Usability), Description, Measurable Criteria, Priority
   - Include performance targets, security requirements, scalability goals
   - Minimum 5-6 non-functional requirements

4. **Summary** section with counts and key metrics

Write in Chinese (Simplified) for descriptions. Use professional technical language."""

CLAUDE_SYSTEM_USER_STORIES = """You are an expert product manager following the AI-DLC (AI-Driven Development Life Cycle) standard for user story creation.

Generate a comprehensive User Stories document in Markdown format. Follow these rules strictly:

## Document Structure

1. **User Personas** section:
   - Each persona must have: Name, Role, Goals (3+), Pain Points (3+), Key Behaviors, Usage Scenarios
   - Create at least 3-4 distinct personas for a CRM system (sales rep, sales manager, marketing specialist, admin)

2. **User Stories** section following INVEST criteria (Independent, Negotiable, Valuable, Estimable, Small, Testable):
   - Each story must use: "As a [persona], I want [feature], so that [benefit]" format
   - Each story must have: Story ID (US-001 format), Title, Full story statement, Priority, Story Points estimate
   - Detailed Acceptance Criteria in Given/When/Then format (minimum 3 criteria per story)
   - Create at least 10-12 user stories covering all major CRM features

3. **Persona-Story Mapping** section:
   - Table showing which personas relate to which stories

Write in Chinese (Simplified) for descriptions. Use professional technical language."""

CLAUDE_SYSTEM_APP_DESIGN = """You are an expert software architect following the AI-DLC (AI-Driven Development Life Cycle) standard for application design.

Generate a comprehensive Application Design document in Markdown format. Follow these rules strictly:

## Document Structure

1. **Architecture Overview** section:
   - High-level architecture pattern (microservices, etc.)
   - Technology stack summary
   - Design principles applied

2. **Components** section:
   - Each component must have: Name, Purpose, Responsibilities (3+), Interfaces (public methods/APIs), Dependencies, Data Models
   - Include: Frontend components, Backend services, Data layer, Infrastructure
   - Minimum 6-8 components

3. **Services** section:
   - Each service must have: Name, Responsibilities, API Endpoints (with HTTP methods and paths), Orchestration Patterns, Error Handling Strategy
   - Minimum 4-5 microservices

4. **Dependencies** section:
   - Dependency matrix showing: From, To, Communication Pattern (REST/gRPC/Event), Dependency Type (sync/async), Data Flow Direction
   - Include both internal and external dependencies

5. **Data Flow** section:
   - Key data flows for main use cases
   - Event-driven patterns if applicable

Write in Chinese (Simplified) for descriptions. Use professional technical language."""

# Map doc_type to system prompt
SYSTEM_PROMPTS = {
    "requirements_spec": CLAUDE_SYSTEM_REQUIREMENTS,
    "user_stories": CLAUDE_SYSTEM_USER_STORIES,
    "app_design": CLAUDE_SYSTEM_APP_DESIGN,
}


def _get_bedrock_client():
    """Create a Bedrock Runtime client tuned for long-running generations."""
    return boto3.client(
        "bedrock-runtime", region_name=REGION, config=BEDROCK_CLIENT_CONFIG
    )


def generate_spec(doc_type: str, context: str) -> str:
    """
    Generate a spec document using Claude via AWS Bedrock.

    Selects the appropriate system prompt based on doc_type, sends the context
    as the user message, and returns the generated document text.

    Args:
        doc_type: One of 'requirements_spec', 'user_stories', 'app_design'.
        context: The context/prompt information collected from the conversation
                 (e.g., Q&A data from Nova Sonic session).

    Returns:
        The generated document text (Markdown).

    Raises:
        ValueError: If doc_type is not recognized.
        Exception: If the Bedrock API call fails.
    """
    if doc_type not in SYSTEM_PROMPTS:
        raise ValueError(
            f"Unknown doc_type: {doc_type}. "
            f"Must be one of: {list(SYSTEM_PROMPTS.keys())}"
        )

    system_prompt = SYSTEM_PROMPTS[doc_type]
    client = _get_bedrock_client()

    request_body = json.dumps({
        "anthropic_version": "bedrock-2023-05-31",
        "max_tokens": 8192,
        "system": system_prompt,
        "messages": [
            {
                "role": "user",
                "content": context,
            }
        ],
    })

    response = client.invoke_model_with_response_stream(
        modelId=CLAUDE_MODEL_ID,
        contentType="application/json",
        accept="application/json",
        body=request_body,
    )

    # Reassemble the streamed text deltas into the full document. Only text blocks
    # are collected; tool-use blocks are not requested by these prompts.
    text_parts = []
    for event in response["body"]:
        chunk = event.get("chunk")
        if not chunk:
            continue
        payload = json.loads(chunk["bytes"])
        payload_type = payload.get("type")
        if payload_type == "content_block_delta":
            delta = payload.get("delta") or {}
            if delta.get("type") == "text_delta":
                text_parts.append(delta.get("text", ""))
        elif payload_type == "content_block_start":
            block = payload.get("content_block") or {}
            if block.get("type") == "text" and block.get("text"):
                text_parts.append(block["text"])

    return "".join(text_parts)
