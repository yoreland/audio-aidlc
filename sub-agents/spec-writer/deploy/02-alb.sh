#!/usr/bin/env bash
# Creates the ALB (public DNS name, but its security group only admits CloudFront),
# the IP target group Fargate tasks register into, and the HTTP:80 listener.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDS="$HERE/ids.env"
# shellcheck disable=SC1090
source "$IDS"

# Three AZs is enough for an ALB and keeps the blast radius small.
SUBNETS=${SUBNET_IDS:-$(aws ec2 describe-subnets --region "$REG" \
  --filters "Name=vpc-id,Values=$VPC" Name=default-for-az,Values=true \
  --query 'Subnets[0:3].SubnetId' --output text)}

ALBARN=$(aws elbv2 create-load-balancer --name spec-writer-alb --type application \
  --scheme internet-facing --ip-address-type ipv4 \
  --subnets $SUBNETS --security-groups "$ALBSG" --region "$REG" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)

ALBDNS=$(aws elbv2 describe-load-balancers --load-balancer-arns "$ALBARN" --region "$REG" \
  --query 'LoadBalancers[0].DNSName' --output text)

# /health is intentionally unauthenticated in main.py, so it works as the probe.
TGARN=$(aws elbv2 create-target-group --name spec-writer-tg --protocol HTTP \
  --port 8080 --vpc-id "$VPC" --target-type ip \
  --health-check-path /health --health-check-interval-seconds 15 \
  --health-check-timeout-seconds 5 --healthy-threshold-count 2 \
  --unhealthy-threshold-count 3 --matcher HttpCode=200 --region "$REG" \
  --query 'TargetGroups[0].TargetGroupArn' --output text)

aws elbv2 modify-target-group-attributes --target-group-arn "$TGARN" --region "$REG" \
  --attributes Key=deregistration_delay.timeout_seconds,Value=20 >/dev/null

LSN=$(aws elbv2 create-listener --load-balancer-arn "$ALBARN" --protocol HTTP \
  --port 80 --default-actions "Type=forward,TargetGroupArn=$TGARN" --region "$REG" \
  --query 'Listeners[0].ListenerArn' --output text)

{
  echo "ALBARN=$ALBARN"
  echo "ALBDNS=$ALBDNS"
  echo "TGARN=$TGARN"
  echo "LSN=$LSN"
  echo "SUBNETS_CSV=$(echo $SUBNETS | tr ' ' ',')"
} >>"$IDS"
cat "$IDS"
