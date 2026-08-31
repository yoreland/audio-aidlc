#!/bin/bash
# =============================================================================
# spec-writer -> Amazon Bedrock AgentCore Runtime deploy (FOR THE ORCHESTRATOR)
#
# Deploy path: AgentCore starter toolkit (`agentcore` CLI from the PyPI package
# `bedrock-agentcore-starter-toolkit`) with **AWS CodeBuild cloud ARM64 build**.
#
# Why CodeBuild and NOT local `docker buildx`: AgentCore Runtime requires a
# linux/arm64 image. This sandbox / build host is x86_64 with NO qemu emulation,
# so a local cross-arch `docker buildx --platform linux/arm64` build fails at the
# first RUN ("exec /bin/sh: Exec format error"). `agentcore deploy` (no --local*
# flags) uploads the source to S3 and builds the ARM64 image in AWS CodeBuild
# (ARM_CONTAINER), then registers the runtime. No local Docker / qemu needed.
#
# This deploys our CUSTOM container: the committed top-level Dockerfile whose
# entrypoint is agent_runtime.py (BedrockAgentCoreApp, /invocations + /ping).
# The toolkit DETECTS and reuses that existing Dockerfile verbatim (it prints
# "Using existing Dockerfile from: .../Dockerfile") - it does NOT generate or
# overwrite it. The reviewed runtime code is shipped unchanged; only the deploy
# mechanism changed (was: local buildx; now: toolkit + CodeBuild).
#
# Region is pinned to us-east-1 (matches agentcore.yaml + the
# us.anthropic.claude-sonnet-4-6 model; runtimes already run in us-east-1 in
# account 077090643075).
#
# Real AWS actions here are BILLABLE (CodeBuild build minutes, ECR push,
# CreateAgentRuntime, S3 source upload) and are run by the ORCHESTRATOR.
#
# Prerequisites (see MANUAL_DEPLOY.md for the full ordered sequence):
#   1. Transaction Search enabled once per account (MANUAL_DEPLOY.md step 1).
#   2. DynamoDB table 'specwriter-tasks' created (MANUAL_DEPLOY.md step 2).
#   3. Execution role 'specwriter-agentcore-exec' created (MANUAL_DEPLOY.md
#      step 3). It grants CW Logs / X-Ray / Bedrock invoke / ECR pull on the
#      specwriter repo / DynamoDB RW on specwriter-tasks.
#   4. `agentcore` CLI available (bedrock-agentcore-starter-toolkit). Install:
#        PYENV_VERSION=3.10.20 pyenv exec pip install bedrock-agentcore-starter-toolkit
#      (Python 3.10 lives behind pyenv in this sandbox; a bare `agentcore` on
#      PATH works too if installed globally.)
#
# CodeBuild service role: `agentcore deploy` AUTO-CREATES a CodeBuild execution
# role named AmazonBedrockAgentCoreSDKCodeBuild-us-east-1-<suffix> (trust
# codebuild.amazonaws.com; ECR push/pull on the specwriter repo, CloudWatch Logs
# on /aws/codebuild/bedrock-agentcore-*, and S3 R/W on the toolkit source
# bucket). It also auto-creates the S3 source bucket
# bedrock-agentcore-codebuild-sources-<account>-us-east-1. The deploying
# identity therefore needs iam:CreateRole/PutRolePolicy, codebuild:*, and s3
# bucket create/put. If your org forbids auto role creation, pre-create the role
# and pass it via `--code-build-execution-role <arn>` on `agentcore configure`
# (see MANUAL_DEPLOY.md), then re-run configure.
# =============================================================================
set -euo pipefail

# ---- Concrete, pinned configuration -----------------------------------------
REGION="us-east-1"
ACCOUNT_ID="077090643075"
ECR_REPO="specwriter"
AGENT_NAME="specwriter"
DDB_TABLE="specwriter-tasks"
EXEC_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/specwriter-agentcore-exec"
ECR_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${ECR_REPO}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# `agentcore` reads/writes .bedrock_agentcore.yaml relative to the CWD, and the
# S3 source upload uses "." as the build context, so run from the agent source
# dir.
cd "$SRC_DIR"

echo "========================================="
echo "spec-writer AgentCore Runtime deploy (toolkit + CodeBuild)"
echo "  region      : ${REGION}"
echo "  account     : ${ACCOUNT_ID}"
echo "  ecr repo    : ${ECR_URI}"
echo "  exec role   : ${EXEC_ROLE_ARN}"
echo "  ddb table   : ${DDB_TABLE}"
echo "  entrypoint  : agent_runtime.py (custom BedrockAgentCoreApp)"
echo "========================================="

# Pick how to invoke the CLI: prefer a bare `agentcore` on PATH; otherwise fall
# back to the pyenv 3.10 interpreter used to install the toolkit in this sandbox.
if command -v agentcore >/dev/null 2>&1; then
  AGENTCORE="agentcore"
else
  AGENTCORE="pyenv exec agentcore"
  export PYENV_VERSION="${PYENV_VERSION:-3.10.20}"
fi
# Silence the toolkit's "no longer supported" recommendation banner in CI output.
export AGENTCORE_SUPPRESS_RECOMMENDATION=1
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}"

# ---- Step 1: (Re)generate the toolkit config --------------------------------
# .bedrock_agentcore.yaml is committed, but re-running configure is idempotent
# and guarantees the config matches this account (entrypoint=agent_runtime.py,
# deployment_type=container, our ECR + exec role, memory disabled -> we use
# DynamoDB, not AgentCore Memory).
echo "==> [1/3] Configuring agent (idempotent; reuses the existing Dockerfile)..."
${AGENTCORE} configure \
  --entrypoint agent_runtime.py \
  --name "${AGENT_NAME}" \
  --execution-role "${EXEC_ROLE_ARN}" \
  --ecr "${ECR_URI}" \
  --requirements-file requirements.txt \
  --deployment-type container \
  --region "${REGION}" \
  --protocol HTTP \
  --disable-memory \
  --non-interactive

# ---- Step 2: Deploy via CodeBuild (cloud ARM64 build, no local Docker) -------
# `agentcore deploy` with no --local* flag => CodeBuild build + CreateAgentRuntime.
# --env passes the runtime environment variable the DynamoDB store reads.
# --auto-update-on-conflict updates the runtime if 'specwriter' already exists.
echo "==> [2/3] Deploying with CodeBuild (cloud ARM64 build, ~3-5 min)..."
${AGENTCORE} deploy \
  --agent "${AGENT_NAME}" \
  --env "SPEC_WRITER_DDB_TABLE=${DDB_TABLE}" \
  --auto-update-on-conflict

# ---- Step 3: Show status (records the agentRuntimeArn / agent_id) -----------
echo "==> [3/3] Deploy submitted. Status:"
${AGENTCORE} status --agent "${AGENT_NAME}"

cat <<EOF

Done. The agentRuntimeArn / agent_id are now recorded in
.bedrock_agentcore.yaml under agents.${AGENT_NAME}.bedrock_agentcore
(agent_arn / agent_id) and are runtime outputs, not committed source.

Verify with a real invoke (>=33-char session id):

  ${AGENTCORE} invoke \\
    --agent ${AGENT_NAME} \\
    --session-id specwriter-verify-session-0000000001 \\
    '{"doc_type":"requirements_spec","context":"Build a CRM for small sales teams (5-20 people): contact management, pipeline tracking, email integration."}'

See MANUAL_DEPLOY.md for the full ordered sequence, the raw AWS-CLI invoke
equivalent, where to see the OTEL trace, and teardown.
EOF
