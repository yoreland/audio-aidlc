# spec-writer: Manual Deploy to Amazon Bedrock AgentCore Runtime

This document is the copy-pasteable deploy runbook for the **orchestrator**.
The coder produced these assets but cannot run the real (billable) AWS deploy.
Every value below is concrete for this account.

| Setting | Value |
| --- | --- |
| Region | `us-east-1` |
| Account | `077090643075` |
| DynamoDB table | `specwriter-tasks` |
| Model | `us.anthropic.claude-sonnet-4-6` |
| ECR repo | `specwriter` |
| Agent runtime name | `specwriter` |
| Execution role | `specwriter-agentcore-exec` |

Pass `--region us-east-1` explicitly on every AWS command. `docker buildx`
must produce a `linux/arm64` image (AgentCore Runtime requirement).

---

## Prerequisites (one-time per account / per table)

### 1. Enable Transaction Search (once per account, idempotent)

Required so the runtime's auto-emitted OTEL traces are searchable in
CloudWatch. Takes up to ~10 minutes to take effect.

```bash
# a) Let X-Ray write spans into the CloudWatch Logs span groups.
aws logs put-resource-policy \
  --policy-name TransactionSearchXRayAccess \
  --policy-document '{
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "TransactionSearchXRayAccess",
        "Effect": "Allow",
        "Principal": { "Service": "xray.amazonaws.com" },
        "Action": "logs:PutLogEvents",
        "Resource": [
          "arn:aws:logs:us-east-1:077090643075:log-group:aws/spans:*",
          "arn:aws:logs:us-east-1:077090643075:log-group:/aws/application-signals/data:*"
        ],
        "Condition": {
          "ArnLike": { "aws:SourceArn": "arn:aws:xray:us-east-1:077090643075:*" },
          "StringEquals": { "aws:SourceAccount": "077090643075" }
        }
      }
    ]
  }' \
  --region us-east-1

# b) Send X-Ray trace segments to CloudWatch Logs.
aws xray update-trace-segment-destination \
  --destination CloudWatchLogs \
  --region us-east-1

# c) Index 100% of traces (demo/eval; lower for production cost control).
aws xray update-indexing-rule \
  --name Default \
  --rule '{"Probabilistic":{"DesiredSamplingPercentage":100}}' \
  --region us-east-1
```

### 2. Create the DynamoDB table (idempotent)

```bash
cd sub-agents/spec-writer
PYENV_VERSION=3.10.20 AWS_REGION=us-east-1 python scripts/create_ddb_table.py
```

Equivalent raw CLI:

```bash
aws dynamodb create-table \
  --table-name specwriter-tasks \
  --attribute-definitions AttributeName=task_id,AttributeType=S \
  --key-schema AttributeName=task_id,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --region us-east-1
```

### 3. Create the execution role

The role trusts `bedrock-agentcore.amazonaws.com` and grants CloudWatch Logs,
X-Ray, Bedrock InvokeModel(+Stream), ECR pull on `specwriter`, and DynamoDB
`PutItem/GetItem/UpdateItem/Scan` on `specwriter-tasks`.

```bash
cd sub-agents/spec-writer

# Create the role with the trust policy.
aws iam create-role \
  --role-name specwriter-agentcore-exec \
  --assume-role-policy-document file://scripts/iam/trust-policy.json \
  --region us-east-1

# Attach the inline permissions policy.
aws iam put-role-policy \
  --role-name specwriter-agentcore-exec \
  --policy-name specwriter-agentcore-permissions \
  --policy-document file://scripts/iam/permissions-policy.json \
  --region us-east-1
```

The resulting role ARN is `arn:aws:iam::077090643075:role/specwriter-agentcore-exec`.

**ECR-pull note:** because we deploy a customer ECR image, the *execution role*
(not just the deployer) needs `ecr:GetAuthorizationToken` +
`ecr:BatchGetImage` + `ecr:GetDownloadUrlForLayer` +
`ecr:BatchCheckLayerAvailability` on the `specwriter` repo. Those are already
in `permissions-policy.json`. If a runtime create/invoke fails to pull the
image, confirm those ECR permissions are present (this is the analog of the
reference project's 424 pull fix).

---

## Deploy sequence

### 4. Build the ARM64 image, push to ECR, and register the runtime

The helper script does ECR ensure/login/build/push and prints the
CreateAgentRuntime call:

```bash
cd sub-agents/spec-writer
./scripts/deploy_agentcore.sh
```

Or run the steps directly:

```bash
cd sub-agents/spec-writer
aws ecr create-repository --repository-name specwriter --region us-east-1 2>/dev/null || true
aws ecr get-login-password --region us-east-1 \
  | docker login --username AWS --password-stdin 077090643075.dkr.ecr.us-east-1.amazonaws.com
docker buildx build --platform linux/arm64 \
  -t 077090643075.dkr.ecr.us-east-1.amazonaws.com/specwriter:latest \
  --push .
```

### 5. CreateAgentRuntime

**As an AWS CLI command:**

```bash
aws bedrock-agentcore-control create-agent-runtime \
  --agent-runtime-name specwriter \
  --agent-runtime-artifact '{"containerConfiguration":{"containerUri":"077090643075.dkr.ecr.us-east-1.amazonaws.com/specwriter:latest"}}' \
  --role-arn arn:aws:iam::077090643075:role/specwriter-agentcore-exec \
  --network-configuration '{"networkMode":"PUBLIC"}' \
  --protocol-configuration '{"serverProtocol":"HTTP"}' \
  --environment-variables '{"SPEC_WRITER_DDB_TABLE":"specwriter-tasks"}' \
  --region us-east-1
```

**As the equivalent MCP `create_agent_runtime` parameters:**

```json
{
  "agent_runtime_name": "specwriter",
  "container_uri": "077090643075.dkr.ecr.us-east-1.amazonaws.com/specwriter:latest",
  "role_arn": "arn:aws:iam::077090643075:role/specwriter-agentcore-exec",
  "network_mode": "PUBLIC",
  "server_protocol": "HTTP",
  "region": "us-east-1",
  "environment_variables": { "SPEC_WRITER_DDB_TABLE": "specwriter-tasks" }
}
```

Record the returned `agentRuntimeArn` (and `agentRuntimeId`) in the task
directory. It is infra output, not committed source.

---

## Invocation contract

The runtime entrypoint (`agent_runtime.py`) accepts a single JSON body:

- **Generate (default):** `{ "doc_type": "...", "context": "..." }` -> returns
  `{ task_id, doc_type, status, result, error }` where `result` is the
  generated Markdown document.
  - `doc_type` is one of `requirements_spec` | `user_stories` | `app_design`
    (aliases: `requirements` -> `requirements_spec`,
    `application_design` -> `app_design`).
- **Approve:** `{ "action": "approve", "task_id": "..." }`
- **Reject:** `{ "action": "reject", "task_id": "...", "rejection_reason": "..." }`
- **Regenerate:** `{ "action": "regenerate", "task_id": "...", "instructions": "..." }`

### 6. Verification invoke (proves the runtime + OTEL work)

Use a `runtimeSessionId` of at least 33 characters.

**As an AWS CLI command:**

```bash
aws bedrock-agentcore invoke-agent-runtime \
  --agent-runtime-arn <agentRuntimeArn-from-step-5> \
  --runtime-session-id specwriter-verify-session-0000000001 \
  --payload '{"doc_type":"requirements_spec","context":"Build a CRM for small sales teams (5-20 people): contact management, pipeline tracking, email integration."}' \
  --region us-east-1 \
  /dev/stdout
```

**As the equivalent MCP `invoke_agent_runtime` parameters:**

```json
{
  "agent_runtime_arn": "<agentRuntimeArn-from-step-5>",
  "runtime_session_id": "specwriter-verify-session-0000000001",
  "payload": "{\"doc_type\":\"requirements_spec\",\"context\":\"Build a CRM for small sales teams (5-20 people): contact management, pipeline tracking, email integration.\"}",
  "qualifier": "DEFAULT"
}
```

Expected: a JSON response with `status: "completed"` and `result` containing a
Markdown requirements document. Full-document generation can take a few minutes
(the model runs up to 8192 output tokens; the runtime keeps the invocation
open, and the Bedrock client uses a 300s read timeout).

---

## Where to see the OTEL trace

Runtime-hosted agents are auto-instrumented; no manual OTEL packages are in the
image. After the invoke (and once Transaction Search has taken effect, ~10 min):

- **CloudWatch GenAI Observability** -> **Bedrock AgentCore** -> **Traces View**
  (filter to the `specwriter` runtime).
- **Transaction Search** over the runtime log group:
  `/aws/bedrock-agentcore/runtimes/<agent_id>-<endpoint>`
  (e.g. `/aws/bedrock-agentcore/runtimes/specwriter-XXXXXXXXXX-DEFAULT`).

---

## Teardown (cost control)

AgentCore runtime, DynamoDB table, CloudWatch spans, and Bedrock invocations are
all billable. When the demo is finished:

```bash
# Delete the agent runtime (stops runtime + endpoint charges).
aws bedrock-agentcore-control delete-agent-runtime \
  --agent-runtime-id <agentRuntimeId-from-step-5> \
  --region us-east-1

# Delete the DynamoDB table.
aws dynamodb delete-table \
  --table-name specwriter-tasks \
  --region us-east-1
```

Equivalent MCP: `delete_agent_runtime` with the `agent_runtime_id`. The ECR
image, execution role, and Transaction Search settings can be left in place for
re-deploys or removed separately if desired.
