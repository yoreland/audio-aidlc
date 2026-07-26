#!/usr/bin/env bash
# Creates the CloudFront distribution in front of the ALB and records its domain.
#
# Caching is disabled and all seven HTTP methods are allowed because every route is
# either a live WebSocket or a mutating JSON API. The AllViewerExceptHostHeader
# origin request policy forwards the viewer Origin header, which main.py checks on
# the WebSocket handshake, while leaving the Host header for the ALB.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IDS="$HERE/ids.env"
# shellcheck disable=SC1090
source "$IDS"

CONFIG=$(mktemp)
sed -e "s|__ALB_DNS_NAME__|$ALBDNS|g" \
    -e "s|__CALLER_REFERENCE__|spec-writer-$(date +%s)|g" \
    "$HERE/cf-distribution.json" >"$CONFIG"

read -r CFID CFDOMAIN < <(aws cloudfront create-distribution \
  --distribution-config "file://$CONFIG" \
  --query 'Distribution.[Id,DomainName]' --output text)
rm -f "$CONFIG"

{
  echo "CFID=$CFID"
  echo "CFDOMAIN=$CFDOMAIN"
} >>"$IDS"

echo "waiting for distribution $CFID to deploy..."
aws cloudfront wait distribution-deployed --id "$CFID"
echo "https://$CFDOMAIN/dashboard/"
