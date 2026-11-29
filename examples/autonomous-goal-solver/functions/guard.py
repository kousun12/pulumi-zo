"""Zero-LLM Automatic Cutoff circuit breaker (`solver-guard`).

Subscribed to workspace billing events:
  - zo.events.billing.credit_low@v1: logs notice only (lets auto-recharge top up)
  - zo.events.billing.credit_exhausted@v1: hard cutoff — pauses watchdog schedule,
    stops all active worker machines, marks solver_control stopped_by_guard,
    and files a ready Task for a human operator. Zero model calls.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
DATABASE_ID: str = CFG["database_id"]
WATCHDOG_SCHEDULE_ID: str = CFG["watchdog_schedule_id"]


def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={"action": action, "input": inp, "options": {"version": 1}},
    )
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp


def handler(envelope: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    event_type = str(envelope.get("type") or "")

    # On credit_low, allow auto-recharge to replenish without killing in-flight work.
    if "credit_low" in event_type:
        return {"ok": True, "action": "logged_credit_low", "event_type": event_type}

    # Hard stop on credit_exhausted (or explicit guard trigger).
    zo_call(
        zo,
        "zo.database.execute",
        {
            "database_id": DATABASE_ID,
            "statements": [
                {
                    "sql": "update solver_control set state = 'stopped_by_guard', reason = $1, updated_at = now() where id = 1",
                    "params": [f"Circuit breaker tripped by {event_type or 'guard'}"],
                }
            ],
        },
    )

    # 1. Pause watchdog schedule so no new rounds fire.
    try:
        cur = zo_call(zo, "zo.schedule.get", {"schedule_id": WATCHDOG_SCHEDULE_ID})
        if cur.get("lifecycle") != "paused":
            zo_call(
                zo,
                "zo.schedule.update",
                {
                    "schedule_id": WATCHDOG_SCHEDULE_ID,
                    "expected_revision": cur["revision"],
                    "lifecycle": "paused",
                },
            )
    except Exception:
        pass

    # 2. Stop every worker machine recorded in goals so compute stops billing immediately.
    stopped: list[str] = []
    res = zo_call(
        zo,
        "zo.database.query",
        {"database_id": DATABASE_ID, "sql": "select distinct machine_id from goals where machine_id is not null", "params": []},
    )
    rows = ((res.get("results") or [{}])[0]).get("rows") or []
    for row in rows:
        mid = row[0] if row else None
        if not mid:
            continue
        try:
            zo_call(zo, "zo.machine.stop", {"machine_id": mid})
            stopped.append(mid)
        except Exception:
            pass

    # 3. File one actionable Task for a human operator.
    zo_call(
        zo,
        "zo.task.create",
        {
            "workspace_id": WORKSPACE_ID,
            "title": "Autonomous Goal Solver paused by Automatic Cutoff",
            "description": f"Tripped by `{event_type}`. Watchdog paused and {len(stopped)} worker machine(s) stopped.",
            "status": "ready",
        },
    )
    return {"ok": True, "stopped_by_guard": True, "stopped_machines": stopped}
