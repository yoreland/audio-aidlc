#!/bin/bash
# =============================================================================
# spec-writer -> Amazon Bedrock AgentCore Runtime deploy (FOR THE ORCHESTRATOR)
#
# Builds the ARM64 container, pushes it to ECR, and prints the exact
# CreateAgentRuntime call. Real AWS actions (buildx push, CreateAgentRuntime)
# are BILLABLE and run by the orchestrator, not the coder.
#
# Region is pinned to us-east-1 and passed explicitly on every AWS command
# (matches agentcore.yaml region and the us.anthropic.claude-sonnet-4-6 model;
# 6 AgentCore runtimes already run in us-east-1 in account 077090643075).
#
# Prerequisites (see MANUAL_DEPLOY.md for the full ordered sequence):
#   1. Transaction Search enabled once per account (scripts + MANUAL_DEPLOY.md).
#   2. DynamoDB table 'specwriter-tasks' created: python scripts/create_ddb_table.py
#   3. Execution role created from scripts/iam/*.json (see create-role commands
#      printed at the end / in MANUAL_DEPLOY.md).
#
# ECR-PULL NOTE (analog of the reference project's 424 fix): for a CUSTOMER ECR
# image, the runtime EXECUTION ROLE must be able to pull it. The permissions
# policy (scripts/iam/permissions-policy.json) already grants
# ecr:GetAuthorizationToken (Resource *) + ecr:BatchGetImage +
# ecr:GetDownloadUrlForLayer + ecr:BatchCheckLayerAvailability on the
# specwriter repo. If CreateAgentRuntime/invoke fails to pull the image,
# confirm those ECR permissions are attached to the execution role.
# =============================================================================
set -euo pipefail

# ---- Concrete, pinned configuration -----------------------------------------
REGION="us-east-1"
ACCOUNT_ID="077090643075"
ECR_REPO="specwriter"
IMAGE_TAG="latest"
AGENT_RUNTIME_NAME="specwriter"
DDB_TABLE="specwriter-tasks"
EXEC_ROLE_NAME="specwriter-agentcore-exec"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

ECR_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/${ECR_REPO}"
IMAGE_URI="${ECR_URI}:${IMAGE_TAG}"
EXEC_ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${EXEC_ROLE_NAME}"

echo "========================================="
echo "spec-writer AgentCore Runtime deploy"
echo "  region      : ${REGION}"
echo "  account     : ${ACCOUNT_ID}"
echo "  ecr image   : ${IMAGE_URI}"
echo "  exec role   : ${EXEC_ROLE_ARN}"
echo "  ddb table   : ${DDB_TABLE}"
echo "========================================="

# ---- Step 1: Create/ensure the ECR repository -------------------------------
echo "==> [1/4] Ensuring ECR repository '${ECR_REPO}' exists..."
aws ecr describe-repositories \
  --repository-names "${ECR_REPO}" \
  --region "${REGION}" >/dev/null 2>&1 \
  || aws ecr create-repository \
       --repository-name "${ECR_REPO}" \
       --region "${REGION}"

# ---- Step 2: Docker login to ECR --------------------------------------------
echo "==> [2/4] Logging in to ECR..."
aws ecr get-login-password --region "${REGION}" \
  | docker login --username AWS --password-stdin \
      "${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"

# ---- Step 3: Build ARM64 image and push -------------------------------------
# AgentCore Runtime requires linux/arm64. buildx builds+pushes in one step.
echo "==> [3/4] Building linux/arm64 image and pushing to ECR..."
docker buildx build \
  --platform linux/arm64 \
  -t "${IMAGE_URI}" \
  --push \
  "${SRC_DIR}"

# ---- Step 4: Print the CreateAgentRuntime call ------------------------------
# The image is now in ECR. Run the following to register the runtime. The
# execution role must already exist (scripts/iam/*.json + create-role commands).
echo "==> [4/4] Image pushed. Register the runtime with:"
cat <<EOF

aws bedrock-agentcore-control create-agent-runtime \\
  --agent-runtime-name ${AGENT_RUNTIME_NAME} \\
  --agent-runtime-artifact '{"containerConfiguration":{"containerUri":"${IMAGE_URI}"}}' \\
  --role-arn ${EXEC_ROLE_ARN} \\
  --network-configuration '{"networkMode":"PUBLIC"}' \\
  --protocol-configuration '{"serverProtocol":"HTTP"}' \\
  --environment-variables '{"SPEC_WRITER_DDB_TABLE":"${DDB_TABLE}"}' \\
  --region ${REGION}

# Record the returned agentRuntimeArn, then verify with a real invoke
# (see MANUAL_DEPLOY.md for the CRM sample payload + >=33-char session id).
EOF

echo ""
echo "Done. See MANUAL_DEPLOY.md for the full ordered sequence and teardown."
