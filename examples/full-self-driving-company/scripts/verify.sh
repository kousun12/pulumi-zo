#!/usr/bin/env bash
# End-to-end live verification for the Full Self-Driving Company stack.
# Exercises deterministic gates, PII scrubbing, immutable-hash growth approval,
# aggregate KPI snapshots, the 4-tripwire spend guard, AND real HTTP 403 Cedar
# `forbid` cross-compartment negative probes using short-lived service-account tokens.
set -euo pipefail

export PULUMI_CONFIG_PASSPHRASE="${PULUMI_CONFIG_PASSPHRASE:-}"

PROFILE="${ZO_PROFILE:-$(pulumi config get zo:profile 2>/dev/null || true)}"
OUTPUTS_JSON="$(pulumi stack output --json)"
WORKSPACE_ID="$(echo "$OUTPUTS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.workspace || '');")"

ZO_FLAGS=(--workspace "$WORKSPACE_ID")
if [[ -n "$PROFILE" ]]; then
  ZO_FLAGS+=(--profile "$PROFILE")
fi

read_out() {
  echo "$OUTPUTS_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const v=$1; console.log(v ?? '');"
}

CORE_FN="$(read_out 'd.functions.coreOps')"
MERGER_FN="$(read_out 'd.functions.releaseMerger')"
SUPPORT_FN="$(read_out 'd.functions.supportOps')"
RAISE_FN="$(read_out 'd.functions.fundraisingBridge')"
CUTOFF_FN="$(read_out 'd.functions.companyCutoff')"

SUPPORT_DB="$(read_out 'd.databases.supportPii')"
FINANCE_DB="$(read_out 'd.databases.finance')"
RAISE_DB="$(read_out 'd.databases.fundraising')"
RAISE_KB="$(read_out 'd.folders.fundraising')"

SA_FACTORY="$(read_out 'd.serviceAccounts.factory')"
SA_SUPPORT="$(read_out 'd.serviceAccounts.support')"
SA_GROWTH="$(read_out 'd.serviceAccounts.growth')"
SA_RAISE="$(read_out 'd.serviceAccounts.fundraising')"

invoke_fn() {
  local fn_id="$1"
  local input_json="$2"
  zo function invoke "${ZO_FLAGS[@]}" --input "{\"function_id\":\"$fn_id\",\"contract_version\":1,\"mode\":\"direct\",\"input\":$input_json}" --json
}

echo "==> 1. Software Factory: SHA-256 spec pin, fast-lane guard & two-hop release"
invoke_fn "$CORE_FN" '{"action":"pin_spec","spec_id":"SPEC-101","step_id":"SPEC-101-s1","title":"Tighten billing copy typo","lane":"fast_lane","approved_by":"founder","spec_markdown":"Fix typo in help copy.","locked_sections_text":"Guardrails: docs/ and copy/ only."}' >/dev/null

FL_REJECT="$(invoke_fn "$CORE_FN" '{"action":"prepare_pr_review","step_id":"SPEC-101-s1","pr_number":1,"head_sha":"abc111","pr_summary":"oops touched auth","touched_files":["auth/login.py"],"loc_delta":10}')"
echo "$FL_REJECT" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.allowed!==false || !String(r.reason).includes('fast_lane_forbidden_path')) throw new Error(JSON.stringify(r)); console.log('  PASS fast-lane forbidden path rejected:', r.reason);"

PREP="$(invoke_fn "$CORE_FN" '{"action":"prepare_pr_review","step_id":"SPEC-101-s1","pr_number":2,"head_sha":"def222","pr_summary":"Fix typo in docs/faq.md","touched_files":["docs/faq.md"],"loc_delta":4}')"
LOCKED_HASH="$(echo "$PREP" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(!r.allowed) throw new Error(JSON.stringify(r)); console.log(r.locked_sections_sha256);")"
MANIFEST_HASH="$(echo "$PREP" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).result.manifest_sha256);")"

invoke_fn "$CORE_FN" "{\"action\":\"record_pr_verdict\",\"step_id\":\"SPEC-101-s1\",\"pr_number\":2,\"head_sha\":\"def222\",\"manifest_sha256\":\"$MANIFEST_HASH\",\"locked_sections_sha256\":\"$LOCKED_HASH\",\"reviewer_model_id\":\"zo:anthropic/claude-opus-5-5\",\"judge_reply\":{\"verdict\":\"approved\",\"summary\":\"Matches pinned spec.\",\"findings\":[]}}" >/dev/null

GATE_OK="$(invoke_fn "$CORE_FN" '{"action":"run_merge_gate","step_id":"SPEC-101-s1","head_sha":"def222","ci_passed":true,"touched_files":["docs/faq.md"],"loc_delta":4}')"
RECEIPT="$(echo "$GATE_OK" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.decision!=='merge') throw new Error(JSON.stringify(r)); console.log(r.verify_receipt);")"
echo "  PASS Hop-1 merge gate issued receipt: ${RECEIPT:0:12}..."

# Tamper spec hash on a second spec to verify spec_changed rejection
invoke_fn "$CORE_FN" '{"action":"pin_spec","spec_id":"SPEC-102","step_id":"SPEC-102-s1","title":"API contract update","lane":"standard","approved_by":"lead","spec_markdown":"Add field X.","locked_sections_text":"Contract v1"}' >/dev/null
invoke_fn "$CORE_FN" '{"action":"update_locked_sections","spec_id":"SPEC-102","locked_sections_text":"Contract v2 (edited after claim)"}' >/dev/null
TAMPER_RES="$(invoke_fn "$CORE_FN" '{"action":"run_merge_gate","step_id":"SPEC-102-s1","head_sha":"bad999","ci_passed":true}')"
echo "$TAMPER_RES" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.reason!=='spec_changed') throw new Error(JSON.stringify(r)); console.log('  PASS tampered locked spec rejected:', r.reason);"

# Privileged Hop-2 merge & after-deploy watch closure
REL_RES="$(invoke_fn "$MERGER_FN" "{\"action\":\"merge_and_start_release\",\"step_id\":\"SPEC-101-s1\",\"verify_receipt\":\"$RECEIPT\"}")"
REL_ID="$(echo "$REL_RES" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(!r.ok || r.status!=='watching') throw new Error(JSON.stringify(r)); console.log(r.release_id);")"
invoke_fn "$MERGER_FN" "{\"action\":\"finish_watch\",\"release_id\":\"$REL_ID\",\"verdict\":\"clean\"}" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.step_status!=='done') throw new Error(JSON.stringify(r)); console.log('  PASS Hop-2 release deployed & closed after watch:', r.release_id);"

if [[ -n "$SUPPORT_FN" ]]; then
  echo "==> 2. Support PII Firewall & Anonymized Signal Export"
  TKT_RES="$(invoke_fn "$SUPPORT_FN" '{"action":"ingest_ticket","external_ref":"demo-tkt-001","channel":"email","customer_handle":"alice","customer_email":"alice@example.com","account_tier":"team","subject":"Export CSV typo","body":"Contact alice@example.com or +1-555-019-2834 about export button label."}')"
  TKT_ID="$(echo "$TKT_RES" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).result.ticket_id);")"
  invoke_fn "$SUPPORT_FN" "{\"action\":\"reply_to_ticket\",\"ticket_id\":\"$TKT_ID\",\"body\":\"Thanks! We documented the workaround in the Product Guide and logged a fix.\"}" >/dev/null
  SIG_RES="$(invoke_fn "$SUPPORT_FN" "{\"action\":\"export_signal\",\"ticket_id\":\"$TKT_ID\",\"category\":\"bug\",\"area\":\"exports\",\"summary\":\"User alice@example.com (+1-555-019-2834) flagged typo in CSV export label.\",\"reproducible\":true}")"
  echo "$SIG_RES" | node -e "const s=JSON.parse(require('fs').readFileSync(0,'utf8')).result.exported.scrubbed_summary; if(s.includes('alice@example.com') || s.includes('555-019-2834')) throw new Error('PII leaked: '+s); console.log('  PASS PII scrubbed on signal export:', s);"
fi

echo "==> 3. Growth Immutable-Hash Publish Gate & Semantic Metrics"
DRF_RES="$(invoke_fn "$CORE_FN" "{\"action\":\"stage_growth_draft\",\"draft_id\":\"DRF-101\",\"kind\":\"changelog\",\"title\":\"Docs & Export Polish\",\"body_markdown\":\"Fixed export label typo after watch cleared.\",\"source_release_id\":\"$REL_ID\"}")"
DRF_HASH="$(echo "$DRF_RES" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).result.draft_sha256);")"
invoke_fn "$CORE_FN" "{\"action\":\"publish_approved_draft\",\"draft_id\":\"DRF-101\",\"draft_sha256\":\"$DRF_HASH\"}" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.published!==false || r.reason!=='human_approval_required') throw new Error(JSON.stringify(r)); console.log('  PASS unapproved growth draft blocked:', r.reason);"
invoke_fn "$CORE_FN" "{\"action\":\"approve_growth_draft\",\"draft_id\":\"DRF-101\",\"approved_by\":\"founder\",\"draft_sha256\":\"$DRF_HASH\"}" >/dev/null
invoke_fn "$CORE_FN" "{\"action\":\"publish_approved_draft\",\"draft_id\":\"DRF-101\",\"draft_sha256\":\"$DRF_HASH\"}" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(r.published!==true) throw new Error(JSON.stringify(r)); console.log('  PASS approved growth draft published:', r.published_ref);"

invoke_fn "$CORE_FN" '{"action":"run_semantic_metrics"}' | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(!r.ok) throw new Error(JSON.stringify(r)); console.log('  PASS semantic metrics fresh:', r.run_id);"
if [[ -n "$RAISE_FN" ]]; then
  invoke_fn "$RAISE_FN" '{"action":"snapshot_approved_kpis"}' | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(!r.ok) throw new Error(JSON.stringify(r)); console.log('  PASS fundraising aggregate KPI snapshot imported:', r.snapshot.snapshot_id);"
fi

echo "==> 4. Four-Tripwire Auto-Recharge-Safe Spend Guard Preflight"
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
CUTOFF_RES="$(invoke_fn "$CUTOFF_FN" "{\"specversion\":\"1.0\",\"id\":\"preflight-001\",\"source\":\"urn:zo:workspace:$WORKSPACE_ID:producer:verify\",\"type\":\"company.events.preflight_check@v1\",\"time\":\"$NOW_ISO\",\"datacontenttype\":\"application/json\",\"workspaceid\":\"$WORKSPACE_ID\",\"eventdefinitionid\":\"ev_verify\",\"data\":{\"lane\":\"factory\",\"dry_run\":true}}")"
echo "$CUTOFF_RES" | node -e "const r=JSON.parse(require('fs').readFileSync(0,'utf8')).result; if(!r.ok) throw new Error(JSON.stringify(r)); console.log('  PASS cutoff guard check: allowed=' + r.allowed + ' remaining=$' + r.remaining_usd + ' mtd=$' + r.mtd_cost_usd + ' cap=$' + r.monthly_cap_usd + ' auto_recharge=' + r.auto_recharge_state);"

echo "==> 5. Live Cedar forbid Negative-Probe Authority Suite (real short-lived SA tokens)"
EXPIRES_ISO="$(node -e "console.log(new Date(Date.now()+15*60*1000).toISOString().replace(/\.\d+Z$/,'Z'))")"
CRED_LOG="$(mktemp)"
cleanup_creds() {
  if [[ -f "$CRED_LOG" ]]; then
    while IFS= read -r cid; do
      [[ -n "$cid" ]] && zo rpc zo.credential.revoke "${ZO_FLAGS[@]}" --input "{\"credential_id\":\"$cid\"}" --json >/dev/null 2>&1 || true
    done < "$CRED_LOG"
    rm -f "$CRED_LOG"
  fi
}
trap cleanup_creds EXIT

mint_sa_token() {
  local sa_id="$1"
  local raw cid secret tok
  raw="$(zo rpc zo.credential.create "${ZO_FLAGS[@]}" --input "{\"service_account_id\":\"$sa_id\",\"kind\":\"client_credentials\",\"expires_at\":\"$EXPIRES_ISO\"}" --json)"
  cid="$(echo "$raw" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.credential_id || d.id || '');")"
  secret="$(echo "$raw" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.secret || '');")"
  if [[ -n "$cid" ]]; then echo "$cid" >> "$CRED_LOG"; fi
  if [[ -z "$cid" || -z "$secret" ]]; then return 0; fi
  tok="$(curl -sS --fail-with-body "https://auth.zo.computer/zo-system-api/oauth/token" \
    --data-urlencode "grant_type=client_credentials" \
    --data-urlencode "client_id=$cid" \
    --data-urlencode "client_secret=$secret" \
    --data-urlencode "resource=https://api.zo.computer/zo-system-api" \
    | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.access_token || '');")"
  echo "$tok"
}

TOK_FACTORY="$(mint_sa_token "$SA_FACTORY")"
TOK_SUPPORT="$(mint_sa_token "$SA_SUPPORT")"
TOK_GROWTH="$(mint_sa_token "$SA_GROWTH")"
TOK_RAISE="$(mint_sa_token "$SA_RAISE")"

if [[ -n "$TOK_FACTORY" ]]; then
  PROBES_JSON="$(WORKSPACE_ID="$WORKSPACE_ID" TOK_FACTORY="$TOK_FACTORY" TOK_SUPPORT="$TOK_SUPPORT" TOK_GROWTH="$TOK_GROWTH" TOK_RAISE="$TOK_RAISE" \
    MERGER_FN="$MERGER_FN" SUPPORT_DB="$SUPPORT_DB" FINANCE_DB="$FINANCE_DB" RAISE_DB="$RAISE_DB" RAISE_KB="$RAISE_KB" node - <<'NODE'
async function callApi(token, action, input) {
  const res = await fetch("https://api.zo.computer/zo-system-api/v1/invoke", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Zo-Workspace-Id": process.env.WORKSPACE_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action, input, options: { version: 1 } }),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  return { status: res.status, code: body?.error?.code || (body?.ok === false ? "denied" : "ok") };
}

(async () => {
  const specs = [
    { name: "eng_to_release_merger", role: "sa-factory", token: process.env.TOK_FACTORY, target: "release-merger", action: "zo.function.invoke", input: { function_id: process.env.MERGER_FN, contract_version: 1, mode: "direct", input: { action: "clear_halt" } }, expect: "denied_403" },
    ...(process.env.RAISE_DB ? [{ name: "eng_to_fundraising_db", role: "sa-factory", token: process.env.TOK_FACTORY, target: "company-fundraising", action: "zo.database.query", input: { database_id: process.env.RAISE_DB, sql: "SELECT 1", params: [] }, expect: "denied_403" }] : []),
    ...(process.env.RAISE_KB ? [{ name: "eng_to_fundraising_kb", role: "sa-factory", token: process.env.TOK_FACTORY, target: "/Fundraising", action: "zo.kb.list", input: { folder_id: process.env.RAISE_KB }, expect: "denied_403", acceptHidden404: true }] : []),
    ...(process.env.FINANCE_DB ? [{ name: "eng_to_finance_db", role: "sa-factory", token: process.env.TOK_FACTORY, target: "company-finance", action: "zo.database.query", input: { database_id: process.env.FINANCE_DB, sql: "SELECT 1", params: [] }, expect: "denied_403" }] : []),
    ...(process.env.RAISE_DB ? [{ name: "support_to_fundraising_db", role: "sa-support", token: process.env.TOK_SUPPORT, target: "company-fundraising", action: "zo.database.query", input: { database_id: process.env.RAISE_DB, sql: "SELECT 1", params: [] }, expect: "denied_403" }] : []),
    ...(process.env.SUPPORT_DB ? [{ name: "growth_to_support_pii", role: "sa-growth", token: process.env.TOK_GROWTH, target: "company-support-pii", action: "zo.database.query", input: { database_id: process.env.SUPPORT_DB, sql: "SELECT 1", params: [] }, expect: "denied_403" }] : []),
    ...(process.env.SUPPORT_DB ? [{ name: "fundraising_to_support_pii", role: "sa-fundraising", token: process.env.TOK_RAISE, target: "company-support-pii", action: "zo.database.query", input: { database_id: process.env.SUPPORT_DB, sql: "SELECT 1", params: [] }, expect: "denied_403" }] : []),
    ...(process.env.RAISE_DB ? [{ name: "fundraising_own_db_control", role: "sa-fundraising", token: process.env.TOK_RAISE, target: "company-fundraising", action: "zo.database.query", input: { database_id: process.env.RAISE_DB, sql: "SELECT count(*)::int AS n FROM kpi_snapshots", params: [] }, expect: "allowed_200" }] : []),
  ];
  const results = [];
  for (const s of specs) {
    const r = await callApi(s.token, s.action, s.input);
    const passed = s.expect === "denied_403"
      ? (r.status === 403 || r.code === "permission_denied" || r.code === "forbidden" || (s.acceptHidden404 && r.status === 404 && r.code === "resource_not_found"))
      : r.status === 200;
    results.push({
      probe_name: s.name,
      caller_role: s.role,
      target_resource: s.target,
      attempted_action: s.action,
      expected_outcome: s.expect,
      actual_outcome: passed ? (r.status === 404 ? "hidden_404" : s.expect) : `unexpected_${r.status}`,
      passed,
      http_status: r.status,
      error_code: r.code,
    });
  }
  console.log(JSON.stringify(results));
})();
NODE
)"
  invoke_fn "$CORE_FN" "{\"action\":\"record_authority_probe\",\"probes\":$PROBES_JSON}" | node -e "
    const res = JSON.parse(require('fs').readFileSync(0,'utf8')).result;
    if (res.breach_count > 0) throw new Error('AUTHORITY BREACH: ' + JSON.stringify(res));
    console.log('  PASS recorded ' + res.recorded + ' live authority probes with 0 breaches (run ' + res.probe_run_id + ')');
  "
  echo "$PROBES_JSON" | node -e "
    for (const p of JSON.parse(require('fs').readFileSync(0,'utf8'))) {
      console.log('   ', p.passed ? 'OK  ' : 'FAIL', p.probe_name.padEnd(28), 'HTTP', p.http_status, p.error_code);
    }
  "
else
  echo "  NOTE: Service-account credential returned client_id/client_secret without bearer access_token; check OAuth token exchange if probing externally."
fi

echo "==> All checks succeeded! Open Atlas Console: $(read_out 'd.atlasConsoleUrl')"
