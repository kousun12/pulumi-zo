#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$DEMO_DIR/../.." && pwd)"

export PULUMI_BACKEND_URL="${PULUMI_BACKEND_URL:-file://$REPO_ROOT/.pulumi-state}"
export PULUMI_CONFIG_PASSPHRASE="${PULUMI_CONFIG_PASSPHRASE:-}"

cd "$DEMO_DIR"

PROFILE="$(pulumi config get zo:profile 2>/dev/null || echo "${ZO_PROFILE:-}")"
WS_ID="$(pulumi config get zo:workspaceId 2>/dev/null || pulumi stack output workspaceId 2>/dev/null || echo "${ZO_WORKSPACE_ID:-}")"
ZO_FLAGS=()
[[ -n "$PROFILE" ]] && ZO_FLAGS+=(--profile "$PROFILE")
[[ -n "$WS_ID" ]] && ZO_FLAGS+=(--workspace "$WS_ID")

cmd="${1:-help}"

case "$cmd" in
  status)
    API_URL="$(pulumi stack output apiStatusUrl)"
    echo "GET $API_URL"
    curl -sS "$API_URL"
    echo ""
    ;;

  dispatch)
    EVENT_ID="$(pulumi stack output eventId)"
    INC_ID="${2:-INC-$(date +%H%M%S)}"
    SERVICE="${3:-payments-api}"
    SEVERITY="${4:-SEV1}"
    SUMMARY="${5:-Elevated 502 rate and p99 latency spike after deploy; Postgres active connections at 100/100.}"
    echo "Dispatching $INC_ID ($SERVICE / $SEVERITY) -> event $EVENT_ID..."
    zo rpc zo.event.dispatch "${ZO_FLAGS[@]}" --input "$(python3 -c '
import json, sys
print(json.dumps({
    "event_id": sys.argv[1],
    "data": {
        "incident_id": sys.argv[2],
        "service": sys.argv[3],
        "severity": sys.argv[4],
        "summary": sys.argv[5],
    }
}))
' "$EVENT_ID" "$INC_ID" "$SERVICE" "$SEVERITY" "$SUMMARY")" --json
    ;;

  drift)
    AGENT_ID="$(pulumi stack output agentId)"
    echo "1) Injecting out-of-band drift on Agent $AGENT_ID..."
    REV="$(zo rpc zo.agent.get "${ZO_FLAGS[@]}" --input "{\"agent_id\":\"$AGENT_ID\"}" --json | python3 -c 'import sys,json; print(json.load(sys.stdin)["revision"])')"
    zo rpc zo.agent.update "${ZO_FLAGS[@]}" --input "{\"agent_id\":\"$AGENT_ID\",\"expected_revision\":$REV,\"description\":\"OUT-OF-BAND MANUAL EDIT (DRIFT!)\"}" --json >/dev/null
    echo "2) Running pulumi refresh to detect live drift..."
    pulumi refresh --yes
    echo "3) Running pulumi up to heal drift back to TypeScript code..."
    pulumi up --yes
    ;;

  destroy)
    pulumi destroy --yes
    ;;

  *)
    echo "Usage: $0 {status|dispatch [inc_id] [service] [severity] [summary]|drift|destroy}"
    ;;
esac
