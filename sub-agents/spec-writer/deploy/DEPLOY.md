# spec-writer deployment

`CloudFront -> ALB -> ECS Fargate (single container)`

The ALB has a public DNS name but its security group only admits the AWS-managed
`com.amazonaws.global.cloudfront.origin-facing` prefix list, so the only usable
entry point is the CloudFront domain.

## Scripts

Run in order from this directory. Each one appends the ids it created to
`ids.env` (git-ignored), which the following scripts source.

| Script | Creates |
| --- | --- |
| `01-foundation.sh` | ECR repo, dashboard token in SSM (SecureString), `/ecs/spec-writer` log group, ECS cluster, both IAM roles, both security groups |
| `02-alb.sh` | ALB, IP target group (health check `GET /health`), HTTP:80 listener |
| `03-cloudfront.sh` | CloudFront distribution, waits until deployed |
| `04-deploy.sh` | Builds and pushes the image, registers a task definition revision, creates or rolls the service, waits for stability |

`04-deploy.sh` is the only script needed for subsequent deployments.

## Runtime configuration

Set by the task definition:

| Variable | Value | Why |
| --- | --- | --- |
| `SPEC_WRITER_HOST` | `0.0.0.0` | The ALB health check and CloudFront traffic have to reach the container |
| `SPEC_WRITER_DASHBOARD_TOKEN` | SSM SecureString via `secrets` | `main.py` refuses to serve authenticated routes on a non-loopback bind without it |
| `SPEC_WRITER_ALLOWED_ORIGINS` | `https://<cloudfront-domain>` | The WebSocket handshake validates `Origin`, which is the CloudFront domain, not loopback |
| `SPEC_WRITER_TASKS_DIR` | `/data/tasks` | Task state is container-local; see the limitation below |

The image installs `uvicorn[standard]` on top of `requirements.txt`. Plain
`uvicorn` ships no WebSocket implementation, so `/ws` would fail to handshake and
the dashboard would never leave the reconnect loop.

CloudFront uses the `CachingDisabled` cache policy and
`AllViewerExceptHostHeader` origin request policy. All seven HTTP methods are
allowed. Caching anything would break both the live WebSocket and the mutating
JSON API, and the viewer `Origin` header must survive to the origin.

## Getting the dashboard URL

```bash
source ids.env
TOKEN=$(aws ssm get-parameter --name /spec-writer/dashboard-token \
  --with-decryption --query Parameter.Value --output text)
echo "https://$CFDOMAIN/dashboard/?token=$TOKEN"
```

## Acceptance test

`../tests/acceptance/acceptance.mjs` drives the deployed URL with headless
Chromium and asserts page load, UI rendering, WebSocket connection, live task
updates from a real Bedrock generation, the 查看文档 and 批准 button flows, that
unauthenticated requests are still rejected, and that there are no console errors
or uncaught exceptions.

```bash
cd ../tests/acceptance
npm install && npx playwright install chromium
BASE_URL="https://$CFDOMAIN" DASHBOARD_TOKEN="$TOKEN" npm run acceptance
```

Screenshots and a JSON report land in `artifacts/`.

`container_smoke.py` is the pre-push equivalent: mount it into the built image to
verify HTTP routes, token gating, and the WebSocket handshake locally.

## Known limitations

- **Task state is not durable.** `task_store` writes to the container filesystem,
  so a task replacement loses task history. `desired-count` is pinned to 1 for
  the same reason: with two tasks the ALB would round-robin requests across two
  independent in-memory task stores and WebSocket event streams. Sharing state
  (DynamoDB/EFS plus a pub/sub fan-out) is a prerequisite for scaling out.
- **No custom domain or TLS certificate.** Traffic uses the default
  `*.cloudfront.net` certificate, and CloudFront talks to the ALB over HTTP.
- **The token is a shared bearer secret** passed in a query string on first load.
  Fine for an internal MVP dashboard, not a substitute for real authentication.
