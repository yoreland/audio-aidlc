#!/usr/bin/env bash
# Foundation resources for the spec-writer deployment: ECR repository, dashboard
# token in SSM, CloudWatch log group, ECS cluster, IAM roles, and the two security
# groups that implement "ALB reachable from CloudFront only".
#
# Idempotent: re-running skips resources that already exist. Writes discovered ids
# to ids.env, which the later scripts source.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDS="$HERE/ids.env"
REG=${AWS_REGION:-us-east-1}
ACC=$(aws sts get-caller-identity --query Account --output text)
VPC=${VPC_ID:-$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true \
  --query 'Vpcs[0].VpcId' --output text --region "$REG")}

aws ecr describe-repositories --repository-names spec-writer --region "$REG" >/dev/null 2>&1 ||
  aws ecr create-repository --repository-name spec-writer \
    --image-scanning-configuration scanOnPush=true --region "$REG" >/dev/null

# The dashboard token gates every authenticated endpoint. Kept in SSM as a
# SecureString and injected via the task definition's `secrets` block so it never
# appears in the task definition or in `describe-tasks` output.
if ! aws ssm get-parameter --name /spec-writer/dashboard-token --region "$REG" >/dev/null 2>&1; then
  TOKEN=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
  aws ssm put-parameter --name /spec-writer/dashboard-token --type SecureString \
    --value "$TOKEN" --region "$REG" >/dev/null
fi

aws logs create-log-group --log-group-name /ecs/spec-writer --region "$REG" 2>/dev/null || true
aws logs put-retention-policy --log-group-name /ecs/spec-writer \
  --retention-in-days 14 --region "$REG"

aws ecs create-cluster --cluster-name spec-writer --region "$REG" >/dev/null

for ROLE in spec-writer-ecs-execution spec-writer-ecs-task; do
  aws iam get-role --role-name "$ROLE" >/dev/null 2>&1 ||
    aws iam create-role --role-name "$ROLE" \
      --assume-role-policy-document "file://$HERE/trust-ecs-tasks.json" >/dev/null
done
render() {
  local out
  out=$(mktemp)
  sed -e "s|__ACCOUNT_ID__|$ACC|g" -e "s|__REGION__|$REG|g" "$1" >"$out"
  echo "$out"
}
EXEC_POLICY=$(render "$HERE/exec-extra.json")
TASK_POLICY=$(render "$HERE/task-bedrock.json")

aws iam attach-role-policy --role-name spec-writer-ecs-execution \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws iam put-role-policy --role-name spec-writer-ecs-execution \
  --policy-name read-dashboard-token --policy-document "file://$EXEC_POLICY"
aws iam put-role-policy --role-name spec-writer-ecs-task \
  --policy-name invoke-bedrock --policy-document "file://$TASK_POLICY"
rm -f "$EXEC_POLICY" "$TASK_POLICY"

# AWS-managed prefix list covering the CloudFront origin-facing IP ranges. Using it
# means the ALB has a public DNS name but only CloudFront can actually reach it.
PL=$(aws ec2 describe-managed-prefix-lists --region "$REG" \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].PrefixListId' --output text)

sg_id() {
  aws ec2 describe-security-groups --region "$REG" \
    --filters "Name=group-name,Values=$1" "Name=vpc-id,Values=$VPC" \
    --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null
}

ALBSG=$(sg_id spec-writer-alb-sg)
if [ "$ALBSG" = "None" ] || [ -z "$ALBSG" ]; then
  ALBSG=$(aws ec2 create-security-group --group-name spec-writer-alb-sg \
    --description "ALB for spec-writer: only CloudFront origin-facing ranges" \
    --vpc-id "$VPC" --region "$REG" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$ALBSG" --region "$REG" \
    --ip-permissions "IpProtocol=tcp,FromPort=80,ToPort=80,PrefixListIds=[{PrefixListId=$PL,Description=cloudfront-origin-facing}]" >/dev/null
fi

SVCSG=$(sg_id spec-writer-svc-sg)
if [ "$SVCSG" = "None" ] || [ -z "$SVCSG" ]; then
  SVCSG=$(aws ec2 create-security-group --group-name spec-writer-svc-sg \
    --description "spec-writer Fargate tasks: only from ALB" \
    --vpc-id "$VPC" --region "$REG" --query GroupId --output text)
  aws ec2 authorize-security-group-ingress --group-id "$SVCSG" --region "$REG" \
    --ip-permissions "IpProtocol=tcp,FromPort=8080,ToPort=8080,UserIdGroupPairs=[{GroupId=$ALBSG,Description=from-alb}]" >/dev/null
fi

{
  echo "REG=$REG"
  echo "ACC=$ACC"
  echo "VPC=$VPC"
  echo "PL=$PL"
  echo "ALBSG=$ALBSG"
  echo "SVCSG=$SVCSG"
} >"$IDS"
cat "$IDS"
