#!/usr/bin/env bash
set -euo pipefail

# Send a realistic sample release webhook payload into the deployed stack so you
# can watch the Docs Agent evaluate a shipped PR and update /workspace/Docs in place.

WEBHOOK_URL="$(pulumi stack output releaseWebhookUrl)"
PR_NUMBER="${1:-42}"
DEPLOY_SHA="${2:-$(date +%s)deadbeef}"
REPO="${3:-$(pulumi config get docs:githubRepo 2>/dev/null || echo 'acme/app')}"

PAYLOAD="$(cat <<JSON
{
  "repo": "${REPO}",
  "environment": "production",
  "deploy_sha": "${DEPLOY_SHA}",
  "pr_number": ${PR_NUMBER},
  "pr_title": "Add browser-only 60s caching for authenticated static assets",
  "pr_author": "alex",
  "changed_files": [
    "src/gateway/headers.py",
    "src/gateway/sign_in.py",
    "tests/gateway/test_headers.py"
  ],
  "pr_body": "## Purpose\\n\\nCuts repeat navigation latency on authenticated Knowledge sites without caching private content at the CDN.\\n\\n## What Changes\\n\\n- Keep CDN-Cache-Control: private, no-store on all authenticated responses.\\n- Keep HTML, data files, images, and SPA fallbacks at Cache-Control: private, no-cache.\\n- Allow browser-only Cache-Control: private, max-age=60 for static .css, .js, and font assets.\\n- Emit Clear-Site-Data: \\"cache\\" on sign-out."
}
JSON
)"

echo "POST ${WEBHOOK_URL}"
curl -sS -X POST "${WEBHOOK_URL}" \
  -H "Content-Type: application/json" \
  -d "${PAYLOAD}" | python3 -m json.tool
