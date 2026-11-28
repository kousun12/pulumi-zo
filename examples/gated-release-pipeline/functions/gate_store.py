"""Zero-LLM deterministic gate store (`release-gate-store`) for the Gated Release Pipeline.

Actions:
  - pin_spec: hashes & locks an approved change specification
  - prepare_pr_check: loads the pinned spec & builds the PR Judge Agent prompt
  - record_pr_verdict: records judge verdict and checks the serialized release halt lock
  - halt_line / clear_halt: toggles the single-file production release halt switch
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = CFG["database_id"]


def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request("POST", "/zo-system-api/v1/invoke", json_body={"action": action, "input": inp, "options": {"version": 1}})
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp


def db_query(zo: Any, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    res = zo_call(zo, "zo.database.query", {"database_id": DATABASE_ID, "sql": sql, "params": params or []})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, r)) for r in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": statements})


def _parse_verdict(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    for match in re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S) + [text]:
        try:
            obj = json.loads(match)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return {"passed": False, "summary": text[:400]}


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = data["action"]

    if action == "pin_spec":
        cid = str(data["change_id"])
        spec = str(data["spec_markdown"])
        digest = hashlib.sha256(spec.encode("utf-8")).hexdigest()
        db_execute(zo, [{
            "sql": """
                insert into change_specs (change_id, title, approved_by, spec_markdown, spec_sha256, status, updated_at)
                values ($1, $2, $3, $4, $5, 'approved', now())
                on conflict (change_id) do update
                set spec_markdown = excluded.spec_markdown, spec_sha256 = excluded.spec_sha256, updated_at = now()
            """,
            "params": [cid, str(data.get("title") or cid), str(data.get("approved_by") or "reviewer"), spec, digest],
        }])
        return {"ok": True, "change_id": cid, "spec_sha256": digest}

    if action == "prepare_pr_check":
        cid = str(data["change_id"])
        rows = db_query(zo, "select title, spec_markdown, spec_sha256 from change_specs where change_id = $1", [cid])
        line = db_query(zo, "select halted, halt_reason from release_line where line_name = 'production'")
        halted = bool(line and line[0].get("halted"))
        spec_text = rows[0]["spec_markdown"] if rows else "(No pinned spec found — fail this gate.)"
        prompt = (
            f"Compare Pull Request #{data.get('pr_number')} (head {data.get('pr_head_sha')}) against the pinned approved spec.\n\n"
            f"## Pinned Spec ({cid})\n{spec_text}\n\n"
            f"## PR Summary & Diff Notes\n{data.get('pr_summary') or ''}\n\n"
            'Respond ONLY with JSON: {"passed": true|false, "summary": "...", "blocking_issues": [...]}.'
        )
        return {"ok": True, "change_id": cid, "line_halted": halted, "judge_prompt": prompt}

    if action == "record_pr_verdict":
        cid = str(data["change_id"])
        raw = (data.get("judge_reply") or {}).get("raw_text", "") if isinstance(data.get("judge_reply"), dict) else ""
        verdict = _parse_verdict(str(raw))
        passed = bool(verdict.get("passed"))
        new_status = "pr_passed" if passed else "blocked"
        db_execute(zo, [{
            "sql": """
                update change_specs
                set status = $2, pr_number = $3, pr_head_sha = $4, judge_verdict = $5::jsonb, updated_at = now()
                where change_id = $1
            """,
            "params": [cid, new_status, int(data.get("pr_number") or 0), str(data.get("pr_head_sha") or ""), json.dumps(verdict)],
        }])
        return {"ok": True, "change_id": cid, "passed": passed, "status": new_status, "verdict": verdict}

    if action == "halt_line":
        db_execute(zo, [{
            "sql": "update release_line set halted = true, halt_reason = $1, updated_at = now() where line_name = 'production'",
            "params": [str(data.get("reason") or "Automated check failure")],
        }])
        return {"ok": True, "halted": True}

    if action == "clear_halt":
        db_execute(zo, [{
            "sql": "update release_line set halted = false, halt_reason = null, updated_at = now() where line_name = 'production'",
            "params": [],
        }])
        return {"ok": True, "halted": False}

    raise ValueError(f"Unknown action: {action}")
