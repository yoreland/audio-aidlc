#!/usr/bin/env bash
# Builds and pushes the image, registers a task definition revision pinned to that
# exact tag, then creates the Fargate service (first run) or rolls it over
# (subsequent runs). Safe to re-run for every deployment.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(dirname "$HERE")"
IDS="$HERE/ids.env"
# shellcheck disable=SC1090
source "$IDS"

URI="$ACC.dkr.ecr.$REG.amazonaws.com/spec-writer"
TAG="$(git -C "$SRC" rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"

echo "==> build $URI:$TAG"
docker build -t "spec-writer:$TAG" "$SRC"

aws ecr get-login-password --region "$REG" |
  docker login --username AWS --password-stdin "$ACC.dkr.ecr.$REG.amazonaws.com" >/dev/null
docker tag "spec-writer:$TAG" "$URI:$TAG"
docker tag "spec-writer:$TAG" "$URI:latest"
# podman defaults to an OCI manifest, which Fargate cannot pull; force Docker v2s2.
PUSH_ARGS=()
docker --version 2>&1 | grep -qi podman && PUSH_ARGS+=(--format=v2s2)
docker push "${PUSH_ARGS[@]}" "$URI:$TAG" >/dev/null
docker push "${PUSH_ARGS[@]}" "$URI:latest" >/dev/null
echo "==> pushed $URI:$TAG"

RENDERED=$(mktemp)
sed -e "s|__IMAGE_URI__|$URI:$TAG|g" \
    -e "s|__ACCOUNT_ID__|$ACC|g" \
    -e "s|__CF_DOMAIN__|$CFDOMAIN|g" \
    -e "s|__REGION__|$REG|g" \
    "$HERE/taskdef.json" >"$RENDERED"

REV=$(aws ecs register-task-definition --cli-input-json "file://$RENDERED" \
  --region "$REG" --query 'taskDefinition.revision' --output text)
rm -f "$RENDERED"
echo "==> registered spec-writer:$REV"

EXISTING=$(aws ecs describe-services --cluster spec-writer --services spec-writer \
  --region "$REG" --query 'services[?status==`ACTIVE`].serviceName' --output text)

if [ -z "$EXISTING" ]; then
  # Public subnets with a public IP so the task can reach ECR and Bedrock without a
  # NAT gateway; inbound is still restricted to the ALB security group.
  aws ecs create-service \
    --cluster spec-writer --service-name spec-writer \
    --task-definition "spec-writer:$REV" --desired-count 1 \
    --launch-type FARGATE --platform-version LATEST \
    --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS_CSV],securityGroups=[$SVCSG],assignPublicIp=ENABLED}" \
    --load-balancers "targetGroupArn=$TGARN,containerName=spec-writer,containerPort=8080" \
    --health-check-grace-period-seconds 60 \
    --deployment-configuration "maximumPercent=200,minimumHealthyPercent=100,deploymentCircuitBreaker={enable=true,rollback=true}" \
    --enable-execute-command --region "$REG" \
    --query 'service.serviceName' --output text
else
  aws ecs update-service --cluster spec-writer --service spec-writer \
    --task-definition "spec-writer:$REV" --region "$REG" \
    --query 'service.taskDefinition' --output text
fi

aws ecs wait services-stable --cluster spec-writer --services spec-writer --region "$REG"
echo "==> service stable on spec-writer:$REV"
echo "==> https://$CFDOMAIN/dashboard/?token=\$(aws ssm get-parameter --name /spec-writer/dashboard-token --with-decryption --query Parameter.Value --output text)"
