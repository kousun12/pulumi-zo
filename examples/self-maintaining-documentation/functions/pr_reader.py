"""Read-only GitHub PR & diff reader (`Scoped tool` pattern).

Exposes only three read-only actions (`get_pr`, `list_files`, `get_diff`) to the
Docs Agent so it can verify exact implementation details when a release webhook's
PR description is terse — without ever holding a raw GitHub token or any write path.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DEFAULT_REPO: str = (CFG.get("github_repo") or "").strip()

READ_ACTIONS = frozenset({"get_pr", "list_files", "get_diff"})
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
MAX_DIFF_CHARS = 24_000
MAX_FILES = 80


def _extract_token(raw: Any) -> str:
    if isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.startswith("{"):
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict):
                    val = parsed.get("GITHUB_TOKEN") or next(iter(parsed.values()), "")
                    return str(val).strip() if val else ""
            except ValueError:
                pass
        return text
    return (os.environ.get("GITHUB_TOKEN") or "").strip()


def _github_request(token: str, path: str, *, accept: str = "application/vnd.github+json") -> tuple[int, str]:
    req = urllib.request.Request(
        f"https://api.github.com/{path.lstrip('/')}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "zo-self-maintaining-docs-pr-reader/1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        return err.code, err.read(512).decode("utf-8", errors="replace")


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    action = str((event or {}).get("action") or "").strip()
    if action not in READ_ACTIONS:
        raise ValueError(f"Unsupported read-only action: {action!r}. Allowed: {sorted(READ_ACTIONS)}")

    pr_number = (event or {}).get("pr_number")
    if not isinstance(pr_number, int) or pr_number < 1:
        raise ValueError("pr_number must be a positive integer")

    requested_repo = str((event or {}).get("repo") or DEFAULT_REPO).strip()
    if DEFAULT_REPO and requested_repo != DEFAULT_REPO:
        raise ValueError(f"Repository {requested_repo!r} is outside configured repo scope {DEFAULT_REPO!r}")
    if not REPO_RE.fullmatch(requested_repo):
        raise ValueError("repo must match owner/name")

    token = _extract_token(context.credentials.get("github"))
    if not token:
        return {
            "status": "not_configured",
            "action": action,
            "repo": requested_repo,
            "pr_number": pr_number,
            "message": "No read-only GitHub token is bound yet. Set docs:githubToken (or docs:githubConnectionId) to enable live PR/diff lookups.",
        }

    if action == "get_pr":
        status, body = _github_request(token, f"repos/{requested_repo}/pulls/{pr_number}")
        if status != 200:
            raise RuntimeError(f"GitHub HTTP {status} fetching PR #{pr_number}: {body[:240]}")
        pr = json.loads(body)
        return {
            "status": "ok",
            "repo": requested_repo,
            "pr_number": pr_number,
            "title": pr.get("title"),
            "state": pr.get("state"),
            "merged": bool(pr.get("merged")),
            "merged_at": pr.get("merged_at"),
            "merge_commit_sha": pr.get("merge_commit_sha"),
            "author": (pr.get("user") or {}).get("login"),
            "labels": [lbl.get("name") for lbl in (pr.get("labels") or []) if isinstance(lbl, dict)],
            "changed_files_total": pr.get("changed_files"),
            "body": (pr.get("body") or "")[:30_000],
        }

    if action == "list_files":
        status, body = _github_request(
            token,
            f"repos/{requested_repo}/pulls/{pr_number}/files?per_page={MAX_FILES}",
        )
        if status != 200:
            raise RuntimeError(f"GitHub HTTP {status} listing files for PR #{pr_number}: {body[:240]}")
        raw = json.loads(body)
        files = [
            {
                "filename": item.get("filename"),
                "status": item.get("status"),
                "additions": item.get("additions"),
                "deletions": item.get("deletions"),
            }
            for item in (raw if isinstance(raw, list) else [])[:MAX_FILES]
            if isinstance(item, dict)
        ]
        return {"status": "ok", "repo": requested_repo, "pr_number": pr_number, "files": files}

    # action == "get_diff"
    status, diff_text = _github_request(
        token,
        f"repos/{requested_repo}/pulls/{pr_number}",
        accept="application/vnd.github.v3.diff",
    )
    if status != 200:
        raise RuntimeError(f"GitHub HTTP {status} fetching diff for PR #{pr_number}: {diff_text[:240]}")
    truncated = len(diff_text) > MAX_DIFF_CHARS
    return {
        "status": "ok",
        "repo": requested_repo,
        "pr_number": pr_number,
        "truncated": truncated,
        "diff": diff_text[:MAX_DIFF_CHARS],
    }
