# AgentCore Runtime container for the spec-writer sub-agent.
#
# AgentCore Runtime requires a linux/arm64 image. Build it with buildx:
#   docker buildx build --platform linux/arm64 -t <ecr>:latest .
#
# The image runs agent_runtime.py, which starts a BedrockAgentCoreApp that
# serves /invocations + /ping on :8080. Runtime-hosted agents are
# auto-instrumented for OTEL by AgentCore Runtime, so NO manual OTEL packages
# (opentelemetry-*, aws-opentelemetry-distro) are installed here.
FROM --platform=linux/arm64 python:3.10-slim

WORKDIR /app

# Install Python dependencies first so the layer is cached across source edits.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy the agent source. The .dockerignore excludes tests/, dashboard/, tasks/,
# __pycache__, and .agents so only what the runtime needs ships in the image.
COPY . .

# BedrockAgentCoreApp listens on 8080 (/invocations + /ping).
EXPOSE 8080

# Launch the runtime entrypoint. app.run() serves the HTTP contract.
CMD ["python", "agent_runtime.py"]
