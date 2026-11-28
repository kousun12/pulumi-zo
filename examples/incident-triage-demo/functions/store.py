"""Deterministic Zero-LLM Postgres Store Function (`triage-store`).

Called by the `incident-triage-pipeline` Zo Workflow before and after the LLM
Incident Triage Analyst Agent runs:
  - action="record_incident": persists incoming incident event & builds Agent prompt
  - action="save_verdict": parses Agent JSON verdict & updates Postgres + audit log
  - action="list_incidents": returns recent incidents for CLI/API verification
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

RUNTIME_CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = RUNTIME_CFG["database_id"]
RUNBOOK_PATH: str = RUNTIME_CFG.get("runbook_path", "/workspace/PulumiDemo/RUNBOOK.md")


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
    res = zo_call(zo, "zo.database.query", {"database_id": DATABASE_ID, "sql": sql, "params": params or []})
    if res.get("error"):
        raise RuntimeError(f"SQL query error: {res['error']}")
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, r)) for r in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    res = zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": statements})
    if res.get("error"):
        raise RuntimeError(f"SQL execute error: {res['error']}")


def parse_agent_verdict(raw_text: str) -> tuple[str, list[str]]:
    text = (raw_text or "").strip()
    if not text:
        return ("No analysis returned by agent.", [])

    candidates = [text]
    fenced = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S)
    candidates.extend(fenced)
    brace = re.search(r"(\{.*\})", text, flags=re.S)
    if brace:
        candidates.append(brace.group(1))

    for cand in candidates:
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict):
                rc = str(obj.get("root_cause") or obj.get("hypothesis") or "").strip()
                acts = obj.get("recommended_actions") or obj.get("actions") or []
                if isinstance(acts, list):
                    acts_clean = [str(a).strip() for a in acts if str(a).strip()][:8]
                else:
                    acts_clean = [str(acts).strip()] if acts else []
                if rc or acts_clean:
                    return (rc or text[:400], acts_clean)
        except Exception:
            continue

    return (text[:500], [])


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = data["action"]

    if action == "record_incident":
        inc_id = str(data["incident_id"])
        service = str(data["service"])
        severity = str(data["severity"]).upper()
        summary = str(data["summary"])
        occ_id = str(data.get("occurrence_id") or "")

        db_execute(
            zo,
            [
                {
                    "sql": """
                        insert into incidents (incident_id, service, severity, summary, status, updated_at)
                        values ($1, $2, $3, $4, 'analyzing', now())
                        on conflict (incident_id) do update
                        set service = excluded.service,
                            severity = excluded.severity,
                            summary = excluded.summary,
                            status = 'analyzing',
                            updated_at = now()
                    """,
                    "params": [inc_id, service, severity, summary],
                },
                {
                    "sql": """
                        insert into triage_audit (incident_id, stage, detail)
                        values ($1, 'ingested', $2::jsonb)
                    """,
                    "params": [inc_id, json.dumps({"service": service, "severity": severity, "occurrence_id": occ_id})],
                },
            ],
        )

        prompt = (
            f"Triage the following production incident using your attached runbook ({RUNBOOK_PATH}).\n\n"
            f"- Incident ID: {inc_id}\n"
            f"- Service: {service}\n"
            f"- Severity: {severity}\n"
            f"- Summary: {summary}\n\n"
            "Respond ONLY with a single JSON object (no markdown commentary outside JSON) with keys:\n"
            '  "root_cause": concise 1-2 sentence root cause hypothesis citing the relevant runbook check,\n'
            '  "recommended_actions": array of 3 concrete, ordered operator actions.\n'
        )
        return {"ok": True, "incident_id": inc_id, "agent_prompt": prompt}

    if action == "save_verdict":
        inc_id = str(data["incident_id"])
        reply_obj = data.get("agent_reply") or {}
        raw_text = (
            reply_obj.get("raw_text")
            if isinstance(reply_obj, dict)
            else str(reply_obj)
        ) or ""
        session_id = str(data.get("agent_session_id") or "")
        err_obj = data.get("agent_error")

        if err_obj and not raw_text:
            status = "failed"
            root_cause = f"Agent error: {err_obj}"
            actions: list[str] = []
        else:
            status = "triaged"
            root_cause, actions = parse_agent_verdict(str(raw_text))

        db_execute(
            zo,
            [
                {
                    "sql": """
                        update incidents
                        set status = $2,
                            root_cause = $3,
                            recommended_actions = $4::jsonb,
                            agent_reply = $5,
                            agent_session_id = $6,
                            updated_at = now()
                        where incident_id = $1
                    """,
                    "params": [inc_id, status, root_cause, json.dumps(actions), str(raw_text)[:8000], session_id],
                },
                {
                    "sql": """
                        insert into triage_audit (incident_id, stage, detail)
                        values ($1, $2, $3::jsonb)
                    """,
                    "params": [
                        inc_id,
                        status,
                        json.dumps({"root_cause": root_cause[:300], "action_count": len(actions), "session_id": session_id}),
                    ],
                },
            ],
        )
        return {
            "ok": True,
            "incident_id": inc_id,
            "status": status,
            "root_cause": root_cause,
            "recommended_actions": actions,
            "agent_session_id": session_id,
        }

    if action == "list_incidents":
        rows = db_query(
            zo,
            """
            select incident_id, service, severity, summary, status, root_cause,
                   recommended_actions, agent_session_id, created_at, updated_at
            from incidents
            order by updated_at desc
            limit 50
            """,
        )
        return {"ok": True, "count": len(rows), "incidents": rows}

    raise ValueError(f"Unknown action: {action}")
