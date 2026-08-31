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
| Agent (runtime) name | `specwriter` |
| Execution role | `specwriter-agentcore-exec` |
| Deploy tool | `agentcore` CLI (`bedrock-agentcore-starter-toolkit`) |
| Build mechanism | **AWS CodeBuild** (cloud ARM64 build) |

## Deploy mechanism: CodeBuild cloud build, NOT local buildx

AgentCore Runtime requires a `linux/arm64` image. The previous runbook built it
locally with `docker buildx --platform linux/arm64`. That path is **dead in this
sandbox**: the host is x86_64 with **no qemu emulation** (AL2023 `dnf` has no
`qemu-user-static`; `binfmt_misc` cannot be mounted), so a local arm64 build
fails at the first `RUN` with `exec /bin/sh: Exec format error`.

Instead we use the **AgentCore starter toolkit** (`agentcore` CLI). `agentcore
deploy` (no `--local*` flag) zips the source, uploads it to S3, and builds the
ARM64 image in **AWS CodeBuild** (`ARM_CONTAINER`), pushes it to ECR, then calls
`CreateAgentRuntime`. No local Docker or qemu is involved. This is the same
cloud-build approach the reference project (`adlc-sample-receipt-precheck`) used
via `npx agentcore deploy`; the difference is that we deploy our **custom
container** (the committed `Dockerfile` whose entrypoint is `agent_runtime.py`, a
`BedrockAgentCoreApp` serving `/invocations` + `/ping`) rather than a toolkit
harness template. The toolkit **detects and reuses our existing `Dockerfile`
verbatim** (it prints `Using existing Dockerfile from: .../Dockerfile`); it does
not generate or overwrite it. The reviewed runtime code ships unchanged; only the
deploy mechanism changed.

The committed config file is `.bedrock_agentcore.yaml` (produced by `agentcore
configure`; see below). `agentcore deploy` writes the resulting `agent_id` /
`agent_arn` back into it as runtime outputs.

---

## Prerequisites (one-time per account / per table)

### 0. Install the AgentCore starter toolkit CLI

Python 3.10 lives behind pyenv in this sandbox (`PYENV_VERSION=3.10.20`; a bare
`python` is not on `PATH`).

```bash
export PYENV_VERSION=3.10.20
pyenv exec pip install bedrock-agentcore-starter-toolkit
# Verify (silence the "no longer supported" banner it prints on every run):
AGENTCORE_SUPPRESS_RECOMMENDATION=1 pyenv exec agentcore --help
```

The commands below use `pyenv exec agentcore`. If you install the CLI globally
so `agentcore` is on `PATH`, drop the `pyenv exec` prefix. `deploy_agentcore.sh`
auto-detects which form is available.

> The toolkit prints a recommendation to migrate to the Node `@aws/agentcore`
> CLI. We intentionally use the Python starter toolkit because it deploys a
> **self-supplied custom Dockerfile** container to CodeBuild; the Node CLI
> scaffolds its own project layout instead of reusing our `agent_runtime.py`
> entrypoint image. Set `AGENTCORE_SUPPRESS_RECOMMENDATION=1` to silence the
> banner.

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
PYENV_VERSION=3.10.20 AWS_REGION=us-east-1 pyenv exec python scripts/create_ddb_table.py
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

### 4. CodeBuild service role + source bucket (auto-created by the toolkit)

`agentcore deploy` (CodeBuild path) needs a **CodeBuild service role** distinct
from the runtime execution role, plus an S3 bucket to stage the source zip. By
default the toolkit **auto-creates both** on first deploy:

- CodeBuild role `AmazonBedrockAgentCoreSDKCodeBuild-us-east-1-<suffix>`
  - trust: `codebuild.amazonaws.com`
  - `ecr:GetAuthorizationToken` (`*`)
  - `ecr:BatchCheckLayerAvailability`, `ecr:BatchGetImage`,
    `ecr:GetDownloadUrlForLayer`, `ecr:PutImage`, `ecr:InitiateLayerUpload`,
    `ecr:UploadLayerPart`, `ecr:CompleteLayerUpload` on the `specwriter` repo ARN
  - `logs:CreateLogGroup/CreateLogStream/PutLogEvents` on
    `arn:aws:logs:us-east-1:077090643075:log-group:/aws/codebuild/bedrock-agentcore-*`
  - `s3:GetObject/PutObject/ListBucket` on the source bucket
- S3 source bucket
  `bedrock-agentcore-codebuild-sources-077090643075-us-east-1`

For auto-creation to work, the **deploying identity** must have
`iam:CreateRole` + `iam:PutRolePolicy` (for the CodeBuild role),
`codebuild:CreateProject/UpdateProject/StartBuild/BatchGetBuilds`, and S3
bucket create/put. If your org forbids the toolkit auto-creating IAM roles,
pre-create the role above and re-run `configure` with
`--code-build-execution-role <arn>` so it is pinned in `.bedrock_agentcore.yaml`:

```bash
cd sub-agents/spec-writer
PYENV_VERSION=3.10.20 AGENTCORE_SUPPRESS_RECOMMENDATION=1 pyenv exec agentcore configure \
  --entrypoint agent_runtime.py --name specwriter \
  --execution-role arn:aws:iam::077090643075:role/specwriter-agentcore-exec \
  --code-build-execution-role arn:aws:iam::077090643075:role/<your-codebuild-role> \
  --ecr 077090643075.dkr.ecr.us-east-1.amazonaws.com/specwriter \
  --requirements-file requirements.txt \
  --deployment-type container --region us-east-1 --protocol HTTP \
  --disable-memory --non-interactive
```

---

## Deploy sequence

### 5. Configure (idempotent) + deploy via CodeBuild

The committed `.bedrock_agentcore.yaml` already encodes this configuration
(`entrypoint: agent_runtime.py`, `deployment_type: container`,
`platform: linux/arm64`, our ECR repo + execution role, `memory.mode:
NO_MEMORY` because we persist to DynamoDB). Re-running `configure` is idempotent
and guarantees the config matches this account.

The helper script runs `configure` + `deploy --env SPEC_WRITER_DDB_TABLE=... +
status` for you:

```bash
cd sub-agents/spec-writer
./scripts/deploy_agentcore.sh
```

Or run the steps directly:

```bash
cd sub-agents/spec-writer
export PYENV_VERSION=3.10.20 AGENTCORE_SUPPRESS_RECOMMENDATION=1
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1

# 5a. Configure (writes .bedrock_agentcore.yaml; reuses the existing Dockerfile).
pyenv exec agentcore configure \
  --entrypoint agent_runtime.py \
  --name specwriter \
  --execution-role arn:aws:iam::077090643075:role/specwriter-agentcore-exec \
  --ecr 077090643075.dkr.ecr.us-east-1.amazonaws.com/specwriter \
  --requirements-file requirements.txt \
  --deployment-type container \
  --region us-east-1 \
  --protocol HTTP \
  --disable-memory \
  --non-interactive

# 5b. Deploy: CodeBuild cloud ARM64 build -> ECR -> CreateAgentRuntime.
#     --env sets the runtime env var the DynamoDB store reads.
#     --auto-update-on-conflict updates the runtime if 'specwriter' already exists.
pyenv exec agentcore deploy \
  --agent specwriter \
  --env SPEC_WRITER_DDB_TABLE=specwriter-tasks \
  --auto-update-on-conflict
```

`deploy` will (a) auto-create the CodeBuild role + S3 source bucket if missing
(step 4), (b) upload the source zip, (c) run the CodeBuild ARM64 build (~3-5 min),
(d) push to ECR, (e) call `CreateAgentRuntime` with our execution role, network
mode `PUBLIC`, protocol `HTTP`, and `SPEC_WRITER_DDB_TABLE=specwriter-tasks`.

Record the returned `agentRuntimeArn` / `agent_id`; the toolkit also writes them
into `.bedrock_agentcore.yaml` under `agents.specwriter.bedrock_agentcore`. Those
are infra outputs, not committed source.

Check status any time:

```bash
pyenv exec agentcore status --agent specwriter
```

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

Use a `session-id` of at least 33 characters.

**Via the toolkit CLI (reads the ARN from `.bedrock_agentcore.yaml`):**

```bash
cd sub-agents/spec-writer
PYENV_VERSION=3.10.20 AGENTCORE_SUPPRESS_RECOMMENDATION=1 pyenv exec agentcore invoke \
  --agent specwriter \
  --session-id specwriter-verify-session-0000000001 \
  '{"doc_type":"requirements_spec","context":"Build a CRM for small sales teams (5-20 people): contact management, pipeline tracking, email integration."}'
```

**As the raw AWS CLI equivalent** (use the `agentRuntimeArn` from step 5):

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

You can also tail logs / list traces through the toolkit:

```bash
PYENV_VERSION=3.10.20 AGENTCORE_SUPPRESS_RECOMMENDATION=1 pyenv exec agentcore status --agent specwriter
```

---

## Teardown (cost control)

AgentCore runtime, DynamoDB table, CloudWatch spans, CodeBuild builds, and
Bedrock invocations are all billable. When the demo is finished:

**Preferred (toolkit) - removes runtime, endpoint, ECR images, and the
CodeBuild project in one shot:**

```bash
cd sub-agents/spec-writer
PYENV_VERSION=3.10.20 AGENTCORE_SUPPRESS_RECOMMENDATION=1 pyenv exec agentcore destroy \
  --agent specwriter --force
# Add --delete-ecr-repo to also delete the ECR repository.
```

`agentcore destroy` removes: the AgentCore endpoint + agent runtime, the ECR
images, the CodeBuild project, and the deployment config. It does NOT delete the
execution role if it is shared, the DynamoDB table, or Transaction Search
settings.

**Raw-CLI equivalents (if you deployed without the toolkit):**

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
image, execution role, CodeBuild role, S3 source bucket, and Transaction Search
settings can be left in place for re-deploys or removed separately if desired.

---

## Orchestrator action checklist (real, billable)

The coder cannot run these. Execute in order; feed results back.

1. `pyenv exec pip install bedrock-agentcore-starter-toolkit` (prereq 0).
2. Transaction Search enable (prereq 1) - once per account.
3. `python scripts/create_ddb_table.py` (prereq 2) - idempotent.
4. Create `specwriter-agentcore-exec` role (prereq 3) - idempotent.
5. `./scripts/deploy_agentcore.sh` (step 5) - **billable**: CodeBuild build,
   ECR push, S3 upload, `CreateAgentRuntime`; auto-creates the CodeBuild role +
   source bucket on first run.
6. `agentcore invoke ...` (step 6) - **billable** Bedrock invocation; confirm a
   `status: "completed"` document AND a trace in CloudWatch (proves OTEL).
7. `agentcore destroy --agent specwriter --force` when done (teardown).
