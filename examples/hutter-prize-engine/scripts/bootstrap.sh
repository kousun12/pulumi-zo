#!/usr/bin/env bash
# Imperative post-`pulumi up` handoff for `examples/hutter-prize-engine`.
#
# Bridges the exact pieces Pulumi cannot declare today:
#   1. Protected `hutter-cert-vault` Knowledge folder under `private` home
#      (ZoFolder does not yet expose `visibility: "protected"` / `parentHome`).
#   2. Writing `golden-enwik9-manifest.json` + granting access SOLELY to
#      `cold-certifier` (zero access for all Agents and other Functions).
#   3. Auto-discovering online enrolled workstations (`sync_compute_inventory`).
#   4. Running Phase 0 zero-key public research harvest (`harvest_research`).
#
# Usage:
#   cd examples/hutter-prize-engine
#   export PULUMI_CONFIG_PASSPHRASE=""
#   ./scripts/bootstrap.sh --profile <your-zo-profile>

set -euo pipefail

PROFILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

ZO_FLAGS=()
if [[ -n "$PROFILE" ]]; then
  ZO_FLAGS+=(--profile "$PROFILE")
fi

WORKSPACE_ID="$(pulumi stack output workspaceId)"
DATABASE_ID="$(pulumi stack output databaseId)"
ORCH_FN_ID="$(pulumi stack output orchestratorFunctionId)"
CERT_FN_ID="$(pulumi stack output coldCertifierFunctionId)"
STACK_NAME="$(pulumi stack --show-name)"

echo "==> Workspace: $WORKSPACE_ID | Stack: $STACK_NAME"

# 1. Create protected Certification Vault under private home (imperative until ZoFolder supports visibility: protected)
echo "==> 1/4 Creating protected hutter-cert-vault under private home..."
VAULT_NAME="HutterCertVault-${STACK_NAME}"
VAULT_JSON="$(zo folder create "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
  --input "{\"parent_home\":\"private\",\"name\":\"${VAULT_NAME}\",\"visibility\":\"protected\",\"idempotency_key\":\"hutter-cert-vault-${STACK_NAME}-v1\"}" \
  --version 1 --json)"
VAULT_FOLDER_ID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print((d.get("folder") or d)["id"])' "$VAULT_JSON")"
echo "    Protected vault folder ID: $VAULT_FOLDER_ID"

# 2. Write immutable golden enwik9 manifest & grant ONLY cold-certifier access
echo "==> 2/4 Writing golden-enwik9-manifest.json & locking vault strictly to cold-certifier..."
MANIFEST_CONTENT='{"enwik9_bytes":1000000000,"enwik9_md5":"e206c3450ac99950df65bf70ef61a12d","enwik9_sha1":"2996e86fb978f93cca8f566cc56998923e7fe581","sota_record_bytes":100424672,"prize_target_bytes":99420425,"max_ram_mib":10240,"max_disk_gb":100,"time_formula":"70000 / geekbench5_score"}'
zo file create "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
  --input "$(python3 -c 'import json,sys; print(json.dumps({"parent_folder_id":sys.argv[1],"name":"golden-enwik9-manifest.json","media_type":"application/json","content":sys.argv[2],"idempotency_key":"golden-enwik9-manifest-v1"}))' "$VAULT_FOLDER_ID" "$MANIFEST_CONTENT")" \
  --version 1 --json >/dev/null

zo grant create "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
  --input "{\"assignee\":{\"type\":\"function\",\"id\":\"${CERT_FN_ID}\"},\"scope\":{\"type\":\"folder\",\"id\":\"${VAULT_FOLDER_ID}\"},\"policy_ids\":[\"policy_zo_knowledge_full_access\"]}" \
  --version 1 --json >/dev/null

zo database execute "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
  --input "$(python3 -c 'import json,sys; print(json.dumps({"database_id":sys.argv[1],"statements":[{"sql":"update campaign_config set cert_vault_folder_id = $1, updated_at = now() where id = '\''default'\''","params":[sys.argv[2]]}]}))' "$DATABASE_ID" "$VAULT_FOLDER_ID")" \
  --version 1 --json >/dev/null

invoke_and_wait() {
  local fn_id="$1"
  local input_json="$2"
  local started run_id out state
  started="$(zo function invoke "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
    --input "{\"function_id\":\"${fn_id}\",\"contract_version\":1,\"mode\":\"background\",\"input\":${input_json}}" \
    --version 1 --json)"
  run_id="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("run_id") or d.get("id") or "")' "$started")"
  for _ in $(seq 1 90); do
    out="$(zo rpc zo.function.get_run "${ZO_FLAGS[@]}" --workspace "$WORKSPACE_ID" \
      --input "{\"function_id\":\"${fn_id}\",\"run_id\":\"${run_id}\"}" --json)"
    state="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d.get("state") or d.get("status") or "")' "$out")"
    if [[ "$state" == "succeeded" ]]; then
      echo "$out"
      return 0
    fi
    if [[ "$state" == "failed" || "$state" == "cancelled" || "$state" == "timed_out" ]]; then
      echo "$out" >&2
      return 1
    fi
    sleep 2
  done
  echo "Timed out waiting for function run ${run_id}" >&2
  return 1
}

# 3. Auto-discover online enrolled workstations (e.g., Threadripper Pro) & cloud quotas
echo "==> 3/4 Discovering enrolled workstations and cloud quota headroom..."
invoke_and_wait "${ORCH_FN_ID}" '{"action":"sync_compute_inventory"}'

# 4. Run Phase 0 zero-key public research harvest
echo "==> 4/4 Running Phase 0 public research harvest..."
invoke_and_wait "${ORCH_FN_ID}" '{"action":"harvest_research"}'

echo ""
echo "Bootstrap complete. Remaining imperative verification before enabling the watchdog:"
echo "  1. Stage official enwik9 (MD5 e206c3450ac99950df65bf70ef61a12d), stratified 10MB/100MB/val100 shards,"
echo "     and baseline fx2-cmix-T onto discovered enrolled machine(s) (or bake enwik9-base / enwik9-gpu-train snapshots)."
echo "  2. Run smoke proofs (IAM vault denial, Rung-0 lossy rejection, SOTA beacon <100.42MB, 1% prize halt <99.42MB)."
echo "  3. Activate the 5-minute watchdog:"
echo "       pulumi config set hutter:watchdogActive true && pulumi up"
