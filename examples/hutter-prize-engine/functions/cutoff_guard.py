"""Zero-LLM Auto-Recharge-Safe Cloud Spend & Failure Circuit Breaker (`hutter-cutoff-guard`).

Checks four independent tripwires (zero model calls):
  1. `credit_exhausted` billing event received
  2. Workspace remaining credit < `campaign_config.balance_floor_usd`
  3. Cumulative metered spend > `campaign_config.spend_cap_usd` via
     `zo.billing.summarize_usage` (critical when `auto_recharge` is enabled!)
  4. `campaign_config.consecutive_failures >= max_consecutive_failures`

Note: Enrolled local workstations incur $0 metered compute; this guard specifically
protects metered Zo Cloud spend (model inference + cloud VMs/GPUs).
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from decimal import Decimal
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


def db_query(zo: Any, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    res = zo_call(zo, "zo.database.query", {"database_id": DATABASE_ID, "sql": sql, "params": params or []})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": statements})


def _pause_and_stop_cloud(zo: Any, new_status: str, reason: str) -> list[str]:
    db_execute(
        zo,
        [
            {
                "sql": "update campaign_config set status = $1, halt_reason = $2, updated_at = now() where id = 'default' and status not in ('prize_threshold_met')",
                "params": [new_status, reason],
            }
        ],
    )
    try:
        cur = zo_call(zo, "zo.schedule.get", {"schedule_id": WATCHDOG_SCHEDULE_ID})
        if cur.get("lifecycle") != "paused":
            zo_call(
                zo,
                "zo.schedule.update",
                {"schedule_id": WATCHDOG_SCHEDULE_ID, "expected_revision": cur["revision"], "lifecycle": "paused"},
            )
    except Exception:
        pass

    stopped: list[str] = []
    rows = db_query(
        zo,
        "select distinct machine_id from compute_jobs where status = 'running' and active_profile != 'enrolled_local' and machine_id is not null",
    )
    for r in rows:
        mid = r.get("machine_id")
        if not mid:
            continue
        try:
            zo_call(zo, "zo.machine.stop", {"machine_id": mid})
            stopped.append(mid)
        except Exception:
            pass

    zo_call(
        zo,
        "zo.task.create",
        {
            "workspace_id": WORKSPACE_ID,
            "title": f"Hutter Prize Engine paused by Automatic Cutoff ({new_status})",
            "description": f"Reason: {reason}. Watchdog paused and {len(stopped)} metered cloud VM(s) stopped.",
            "status": "ready",
        },
    )
    return stopped


def handler(envelope: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    event_type = str(envelope.get("type") or "")
    camps = db_query(zo, "select * from campaign_config where id = 'default'")
    if not camps:
        return {"ok": True, "tripped": False}
    camp = camps[0]
    if camp["status"] == "prize_threshold_met":
        return {"ok": True, "tripped": False, "status": "prize_threshold_met"}

    # Tripwire 1: credit_exhausted event
    if "credit_exhausted" in event_type:
        stopped = _pause_and_stop_cloud(zo, "paused_budget", f"Billing event: {event_type}")
        return {"ok": True, "tripped": True, "tripwire": "credit_exhausted", "stopped_cloud": stopped}

    # Tripwire 2: balance floor check
    balance_floor = Decimal(str(camp["balance_floor_usd"]))
    try:
        bal = zo_call(zo, "zo.billing.get_credit_balance", {"workspace_id": WORKSPACE_ID})
        credit = bal.get("credit") or {}
        rem = credit.get("remaining")
        if credit.get("status") == "available" and rem is not None and Decimal(str(rem)) < balance_floor:
            stopped = _pause_and_stop_cloud(
                zo,
                "paused_budget",
                f"Workspace credit ${rem} dropped below floor ${balance_floor}",
            )
            return {"ok": True, "tripped": True, "tripwire": "balance_floor", "stopped_cloud": stopped}
    except Exception:
        pass

    # Tripwire 3: cumulative spend cap (auto-recharge-safe!)
    spend_cap = Decimal(str(camp["spend_cap_usd"]))
    try:
        started_iso = str(camp.get("started_at") or datetime.now(timezone.utc).isoformat()).replace(" ", "T")
        if not started_iso.endswith("Z") and "+" not in started_iso:
            started_iso += "Z"
        end_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        usage = zo_call(
            zo,
            "zo.billing.summarize_usage",
            {
                "workspace_id": WORKSPACE_ID,
                "period": {"start": started_iso, "end": end_iso},
                "group_by": ["product"],
            },
        )
        total_cost = Decimal("0")
        for row in usage.get("rows") or usage.get("groups") or []:
            if row.get("recorded_cost") is not None:
                total_cost += Decimal(str(row["recorded_cost"]))
        if usage.get("recorded_cost") is not None and total_cost == Decimal("0"):
            total_cost = Decimal(str(usage["recorded_cost"]))
        if total_cost > spend_cap:
            stopped = _pause_and_stop_cloud(
                zo,
                "paused_budget",
                f"Cumulative metered spend ${total_cost:.2f} exceeded spend cap ${spend_cap:.2f}",
            )
            return {"ok": True, "tripped": True, "tripwire": "spend_cap", "recorded_cost": str(total_cost), "stopped_cloud": stopped}
    except Exception:
        pass

    # Tripwire 4: consecutive failure streak
    if int(camp["consecutive_failures"]) >= int(camp["max_consecutive_failures"]):
        stopped = _pause_and_stop_cloud(
            zo,
            "paused_failure",
            f"Consecutive failure streak {camp['consecutive_failures']} >= {camp['max_consecutive_failures']}",
        )
        return {"ok": True, "tripped": True, "tripwire": "failure_streak", "stopped_cloud": stopped}

    return {"ok": True, "tripped": False, "event_type": event_type}
