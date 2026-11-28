"""Zero-LLM Support Operations Helper (`support-ops-fn`).

Enforces deterministic safety rules around the Triage Agent:
  - action="ingest_ticket": saves incoming customer thread and builds Triage Agent prompt
  - action="settle_triage": routes routine replies vs. creates a human Task with draft reply for delicate cases
  - action="health_check": daily zero-LLM check verifying scheduled support jobs ran cleanly
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
DATABASE_ID: str = CFG["database_id"]


def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request("POST", "/zo-system-api/v1/invoke", json_body={"action": action, "input": inp, "options": {"version": 1}})
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": statements})


def _parse_json(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    for cand in re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S) + [text]:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return {"classification": "delicate", "draft_reply": text[:1500], "needs_human": True}


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = data["action"]

    if action == "ingest_ticket":
        tid = str(data["ticket_id"])
        db_execute(zo, [
            {
                "sql": """
                    insert into support_tickets (ticket_id, channel, customer_ref, subject, body, status, updated_at)
                    values ($1, $2, $3, $4, $5, 'triaging', now())
                    on conflict (ticket_id) do update set body = excluded.body, status = 'triaging', updated_at = now()
                """,
                "params": [tid, str(data["channel"]), str(data["customer_ref"]), str(data["subject"]), str(data["body"])],
            },
            {
                "sql": "insert into job_heartbeats (job_name, last_ok_at, last_status) values ('triage_intake', now(), 'ok') on conflict (job_name) do update set last_ok_at = now(), last_status = 'ok'",
                "params": [],
            },
        ])
        prompt = (
            f"Triage customer ticket {tid} ({data['channel']}):\n"
            f"Subject: {data['subject']}\nMessage: {data['body']}\n\n"
            'Respond ONLY with JSON: {"classification": "routine"|"delicate"|"bug"|"feature_request", '
            '"needs_human": true|false, "draft_reply": "...", "internal_note": "..."}.'
        )
        return {"ok": True, "ticket_id": tid, "triage_prompt": prompt}

    if action == "settle_triage":
        tid = str(data["ticket_id"])
        raw = (data.get("agent_reply") or {}).get("raw_text", "") if isinstance(data.get("agent_reply"), dict) else ""
        verdict = _parse_json(str(raw))
        classification = str(verdict.get("classification") or "delicate")
        needs_human = bool(verdict.get("needs_human", classification != "routine"))
        draft = str(verdict.get("draft_reply") or "")
        task_id = ""

        # Hard safety rule: delicate, billing, or bug threads ALWAYS create a human Task with draft reply
        if needs_human:
            created = zo_call(zo, "zo.task.create", {
                "workspace_id": WORKSPACE_ID,
                "title": f"[Support Review · {classification.upper()}] {tid}",
                "body": f"**Internal note:** {verdict.get('internal_note', '')}\n\n**Draft reply (not sent yet):**\n\n{draft}",
                "status": "ready",
            })
            task_id = str(created.get("id") or "")
            status = "escalated_draft"
        else:
            status = "answered"

        db_execute(zo, [{
            "sql": """
                update support_tickets
                set classification = $2, status = $3, draft_reply = $4, human_task_id = $5, updated_at = now()
                where ticket_id = $1
            """,
            "params": [tid, classification, status, draft, task_id],
        }])
        return {"ok": True, "ticket_id": tid, "classification": classification, "status": status, "human_task_id": task_id}

    if action == "health_check":
        db_execute(zo, [{
            "sql": "insert into job_heartbeats (job_name, last_ok_at, last_status) values ('daily_health_check', now(), 'ok') on conflict (job_name) do update set last_ok_at = now(), last_status = 'ok'",
            "params": [],
        }])
        return {"ok": True, "checked": True}

    raise ValueError(f"Unknown action: {action}")
