"""Incoming release webhook receiver -> Zo Event bus (`release_shipped@v1`).

Implements the Incoming webhook pattern:
  - Verifies `X-Hub-Signature-256` when a `webhook_secret` credential slot is bound.
  - Accepts either GitHub `pull_request` (closed + merged) webhooks or direct CI
    post-deploy JSON payloads.
  - Dispatches one deduplicated `release_shipped` event with `idempotency_key` and
    returns `202 Accepted` immediately without blocking GitHub or CI.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
EVENT_ID: str = CFG["release_event_id"]
ALLOWED_REPO: str = (CFG.get("github_repo") or "").strip()
TARGET_BRANCH: str = (CFG.get("target_branch") or "main").strip()
MAX_PR_BODY_CHARS = 30_000
MAX_CHANGED_FILES = 80


def _extract_secret(raw: Any, env_key: str) -> str:
    if isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.startswith("{"):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    val = parsed.get(env_key) or next(iter(parsed.values()), "")
                    return str(val).strip() if val else ""
            except ValueError:
                pass
        return text
    return (os.environ.get(env_key) or "").strip()


def _signature_valid(secret: str, body: bytes, header: str | None) -> bool:
    if not secret:
        # Allow local smoke-testing with scripts/trigger-release.sh before a secret is bound.
        return True
    if not header or not header.startswith("sha256="):
        return False
    expected = hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected.encode("ascii"), header.removeprefix("sha256=").encode("ascii"))


def _normalize_release(headers: dict[str, str], payload: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
    """Normalize either a GitHub webhook or direct CI release payload into event data."""
    gh_event = headers.get("x-github-event", "").strip()
    delivery_id = headers.get("x-github-delivery", "").strip()

    # Path 1: GitHub `pull_request` webhook (merged onto target branch)
    if gh_event == "pull_request":
        pr = payload.get("pull_request")
        if payload.get("action") != "closed" or not isinstance(pr, dict) or not pr.get("merged"):
            return None, "ignored_unmerged_pr"
        base_ref = (pr.get("base") or {}).get("ref") or ""
        if TARGET_BRANCH and base_ref != TARGET_BRANCH:
            return None, "ignored_non_target_branch"
        repo = (payload.get("repository") or {}).get("full_name") or ""
        if ALLOWED_REPO and repo != ALLOWED_REPO:
            return None, "ignored_repo"
        pr_number = int(pr.get("number") or 0)
        merge_sha = str(pr.get("merge_commit_sha") or "")
        body_text = str(pr.get("body") or "")
        data = {
            "repo": repo[:200],
            "environment": "production",
            "deploy_sha": merge_sha[:64],
            "pr_number": pr_number,
            "pr_title": str(pr.get("title") or f"PR #{pr_number}")[:400],
            "pr_url": str(pr.get("html_url") or "")[:500],
            "pr_author": str((pr.get("user") or {}).get("login") or "unknown")[:100],
            "changed_files": [],
            "pr_body": body_text[:MAX_PR_BODY_CHARS],
            "pr_body_truncated": len(body_text) > MAX_PR_BODY_CHARS,
        }
        idem = f"release:{repo}:{pr_number}:{merge_sha or delivery_id}"
        return data, idem

    # Path 2: Direct CI post-deploy JSON payload (or scripts/trigger-release.sh)
    repo = str(payload.get("repo") or ALLOWED_REPO or "example/app").strip()[:200]
    if ALLOWED_REPO and repo != ALLOWED_REPO:
        return None, "ignored_repo"
    environment = str(payload.get("environment") or "production").strip()[:64]
    pr_number = int(payload.get("pr_number") or 0)
    if pr_number < 1:
        return None, "invalid_pr_number"
    deploy_sha = str(payload.get("deploy_sha") or payload.get("merge_sha") or "").strip()[:64]
    raw_files = payload.get("changed_files")
    changed_files = (
        [str(f)[:300] for f in raw_files[:MAX_CHANGED_FILES] if isinstance(f, str) and f.strip()]
        if isinstance(raw_files, list)
        else []
    )
    body_text = str(payload.get("pr_body") or "")
    data = {
        "repo": repo,
        "environment": environment,
        "deploy_sha": deploy_sha,
        "pr_number": pr_number,
        "pr_title": str(payload.get("pr_title") or f"PR #{pr_number}").strip()[:400],
        "pr_url": str(payload.get("pr_url") or f"https://github.com/{repo}/pull/{pr_number}")[:500],
        "pr_author": str(payload.get("pr_author") or "unknown").strip()[:100],
        "changed_files": changed_files,
        "pr_body": body_text[:MAX_PR_BODY_CHARS],
        "pr_body_truncated": len(body_text) > MAX_PR_BODY_CHARS,
    }
    idem_suffix = deploy_sha or delivery_id or str(payload.get("idempotency_key") or pr_number)
    return data, f"release:{repo}:{environment}:{pr_number}:{idem_suffix}"


async def _read_body(receive: Any) -> bytes:
    chunks: list[bytes] = []
    while True:
        msg = await receive()
        chunks.append(msg.get("body", b""))
        if not msg.get("more_body", False):
            return b"".join(chunks)


async def _respond(send: Any, status: int, body: dict[str, Any]) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [(b"content-type", b"application/json")],
        }
    )
    await send({"type": "http.response.body", "body": json.dumps(body).encode("utf-8")})


async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
    method = scope.get("method", "GET").upper()
    if method == "GET":
        await _respond(
            send,
            200,
            {
                "ok": True,
                "service": "self-maintaining-docs-release-webhook",
                "event_id": EVENT_ID,
                "allowed_repo": ALLOWED_REPO or "*",
            },
        )
        return

    if method != "POST":
        await _respond(send, 405, {"error": "method_not_allowed"})
        return

    context = scope["state"]["zo"]
    headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
    raw_body = await _read_body(receive)

    secret = _extract_secret(context.credentials.get("webhook_secret"), "WEBHOOK_SECRET")
    if not _signature_valid(secret, raw_body, headers.get("x-hub-signature-256")):
        await _respond(send, 401, {"error": "invalid_signature"})
        return

    try:
        payload = json.loads(raw_body.decode("utf-8") or "{}")
    except ValueError:
        await _respond(send, 400, {"error": "invalid_json"})
        return
    if not isinstance(payload, dict):
        await _respond(send, 400, {"error": "payload_must_be_object"})
        return

    data, key_or_reason = _normalize_release(headers, payload)
    if data is None:
        status = 400 if key_or_reason == "invalid_pr_number" else 202
        await _respond(send, status, {"accepted": False, "reason": key_or_reason})
        return

    try:
        resp = context.zo.request(
            "POST",
            "/zo-system-api/v1/invoke",
            json_body={
                "action": "zo.event.dispatch",
                "input": {
                    "event_id": EVENT_ID,
                    "idempotency_key": key_or_reason[:200],
                    "data": data,
                },
                "options": {"version": 1},
            },
        )
        result = resp.get("result") if isinstance(resp, dict) else {}
        occ_id = result.get("occurrence_id") or result.get("id") if isinstance(result, dict) else None
    except Exception as exc:  # noqa: BLE001 (surface 502 so GitHub/CI retries delivery)
        await _respond(send, 502, {"error": "dispatch_failed", "detail": type(exc).__name__})
        return

    await _respond(
        send,
        202,
        {
            "accepted": True,
            "occurrence_id": occ_id,
            "idempotency_key": key_or_reason[:200],
            "pr_number": data["pr_number"],
            "repo": data["repo"],
        },
    )
