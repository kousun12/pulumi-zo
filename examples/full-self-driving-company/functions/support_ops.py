"""Compartmentalized Support PII Tool (`support-desk-ops`).

Runs inside `grp-support-ops` with read/write access to `company-support-pii`.
Exposes narrow scoped actions so the Support Agent never touches raw help-desk API
keys and only anonymized, PII-scrubbed feedback signals leave for `company-core`.
"""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
SUPPORT_DB_ID: str = CFG["support_database_id"]
CORE_OPS_FN_ID: str = CFG["core_ops_function_id"]

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"\+?\d[\d\s().-]{7,}\d")


def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={"action": action, "input": inp, "options": {"version": 1}},
    )
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp


def db_query(zo: Any, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    res = zo_call(zo, "zo.database.query", {"database_id": SUPPORT_DB_ID, "sql": sql, "params": params or []})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": SUPPORT_DB_ID, "statements": statements})


def scrub(text: str) -> str:
    return PHONE_RE.sub("[redacted-phone]", EMAIL_RE.sub("[redacted-email]", text))


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = str(data["action"])

    if action == "ingest_ticket":
        ext_ref = str(data["external_ref"])
        existing = db_query(zo, "SELECT ticket_id, status FROM ticket_threads WHERE external_ref = $1", [ext_ref])
        ticket_id = existing[0]["ticket_id"] if existing else f"tkt_{uuid.uuid4().hex[:10]}"
        msg_id = f"msg_{uuid.uuid4().hex[:10]}"
        stmts: list[dict[str, Any]] = []
        if not existing:
            stmts.append(
                {
                    "sql": """
                        INSERT INTO ticket_threads
                          (ticket_id, external_ref, channel, customer_handle, customer_email, account_tier, subject, status)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
                    """,
                    "params": [
                        ticket_id,
                        ext_ref,
                        str(data.get("channel") or "email"),
                        str(data.get("customer_handle") or "customer"),
                        data.get("customer_email"),
                        str(data.get("account_tier") or "unknown"),
                        str(data.get("subject") or "Support request")[:300],
                    ],
                }
            )
        stmts.append(
            {
                "sql": "INSERT INTO ticket_messages (message_id, ticket_id, direction, body_text) VALUES ($1, $2, 'inbound', $3)",
                "params": [msg_id, ticket_id, str(data["body"])[:8000]],
            }
        )
        db_execute(zo, stmts)
        return {"ok": True, "ticket_id": ticket_id, "message_id": msg_id, "deduplicated": bool(existing)}

    if action == "reply_to_ticket":
        ticket_id = str(data["ticket_id"])
        body = str(data["body"])[:4000]
        msg_id = f"msg_{uuid.uuid4().hex[:10]}"
        db_execute(
            zo,
            [
                {
                    "sql": "INSERT INTO ticket_messages (message_id, ticket_id, direction, body_text) VALUES ($1, $2, 'outbound_agent', $3)",
                    "params": [msg_id, ticket_id, body],
                },
                {
                    "sql": "UPDATE ticket_threads SET status = 'replied', updated_at = now() WHERE ticket_id = $1",
                    "params": [ticket_id],
                },
            ],
        )
        return {"ok": True, "ticket_id": ticket_id, "message_id": msg_id, "status": "replied"}

    if action == "escalate_ticket":
        ticket_id = str(data["ticket_id"])
        reason = scrub(str(data.get("reason") or "Outside documented policy"))
        task = zo_call(
            zo,
            "zo.task.create",
            {
                "workspace_id": WORKSPACE_ID,
                "title": f"Support escalation: {ticket_id}",
                "description": f"Human review required (PII omitted; inspect inside support compartment).\n\nReason: {reason}",
                "status": "ready",
            },
        )
        task_id = str(task.get("id") or "")
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE ticket_threads SET status = 'escalated', escalation_task_id = $2, updated_at = now() WHERE ticket_id = $1",
                    "params": [ticket_id, task_id],
                }
            ],
        )
        return {"ok": True, "ticket_id": ticket_id, "status": "escalated", "task_id": task_id}

    if action == "export_signal":
        ticket_id = str(data["ticket_id"])
        threads = db_query(zo, "SELECT external_ref, channel, account_tier, subject FROM ticket_threads WHERE ticket_id = $1", [ticket_id])
        if not threads:
            return {"ok": False, "reason": "ticket_not_found"}
        t = threads[0]
        raw_summary = str(data.get("summary") or t["subject"])
        cleaned_summary = scrub(raw_summary)
        inv = zo_call(
            zo,
            "zo.function.invoke",
            {
                "function_id": CORE_OPS_FN_ID,
                "contract_version": 1,
                "mode": "direct",
                "input": {
                    "action": "record_signal",
                    "source_kind": "ticket",
                    "source_ref": t["external_ref"],
                    "account_tier": t["account_tier"],
                    "category": str(data.get("category") or "bug"),
                    "area": str(data.get("area") or "general"),
                    "summary": cleaned_summary,
                    "churn_risk": bool(data.get("churn_risk", False)),
                    "reproducible": bool(data.get("reproducible", False)),
                },
            },
        )
        return {"ok": True, "ticket_id": ticket_id, "exported": inv.get("result", inv)}

    raise ValueError(f"Unknown action: {action}")
