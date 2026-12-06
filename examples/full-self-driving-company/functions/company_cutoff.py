"""Zero-LLM Auto-Recharge-Safe 4-Tripwire Spend & Failure Guard (`company-cutoff`).

Handles both Zo CloudEvents (`credit_low`, `credit_exhausted`) and direct preflight checks:
  1. Native billing events (`zo.events.billing.credit_low@v1` / `credit_exhausted@v1`)
  2. Workspace remaining credit < `pace_config.balance_floor_usd`
  3. Cumulative month-to-date metered spend > `pace_config.monthly_cap_usd` (via
     `zo.billing.summarize_usage` — essential when `auto_recharge` is enabled)
  4. Per-lane `failure_streaks.consecutive_fails >= 3` — pauses ONLY the affected lane
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
CORE_DB_ID: str = CFG["core_database_id"]
SCHEDULE_IDS: list[str] = list(CFG.get("schedule_ids") or [])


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
    res = zo_call(zo, "zo.database.query", {"database_id": CORE_DB_ID, "sql": sql, "params": params or []})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": CORE_DB_ID, "statements": statements})


def _extract_amount(val: Any) -> Decimal | None:
    if val is None:
        return None
    if isinstance(val, dict):
        raw = val.get("amount")
        return Decimal(str(raw)) if raw is not None else None
    return Decimal(str(val))


def _pause_lane(zo: Any, lane: str | None, reason: str, create_task: bool = True) -> list[str]:
    paused_schedules: list[str] = []
    if lane:
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE failure_streaks SET paused = true, last_error_summary = $2, updated_at = now() WHERE lane = $1",
                    "params": [lane, reason],
                },
                {
                    "sql": "UPDATE department_budgets SET paused = true, pause_reason = $2, updated_at = now() WHERE lane = $1",
                    "params": [lane, reason],
                },
            ],
        )
    else:
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE department_budgets SET paused = true, pause_reason = $1, updated_at = now()",
                    "params": [reason],
                },
                {
                    "sql": "UPDATE release_lock SET pipeline_paused = true, halt_reason = $1, halted_at = now(), halted_by = 'company-cutoff', updated_at = now() WHERE id = 1",
                    "params": [reason],
                },
            ],
        )
        for sid in SCHEDULE_IDS:
            try:
                cur = zo_call(zo, "zo.schedule.get", {"schedule_id": sid})
                if cur.get("lifecycle") != "paused":
                    zo_call(
                        zo,
                        "zo.schedule.update",
                        {
                            "schedule_id": sid,
                            "expected_revision": cur["revision"],
                            "display_name": cur["display_name"],
                            "description": cur.get("description") or "",
                            "rrule": cur["rrule"],
                            "start_at": cur["start_at"],
                            "timezone": cur["timezone"],
                            "data": cur.get("data") or {},
                            "lifecycle": "paused",
                        },
                    )
                    paused_schedules.append(sid)
            except Exception:
                continue

    if create_task:
        try:
            zo_call(
                zo,
                "zo.task.create",
                {
                    "workspace_id": WORKSPACE_ID,
                    "title": f"Company Cutoff tripped ({lane or 'workspace'})",
                    "body": f"Zero-LLM guard paused `{lane or 'all lanes'}`.\n\nReason: {reason}",
                    "status": "ready",
                },
            )
        except Exception:
            pass
    return paused_schedules


def handler(payload: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    event_type = str(payload.get("type") or "")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    target_lane = data.get("lane") or payload.get("lane")
    dry_run = bool(data.get("dry_run") or payload.get("dry_run", False))

    cfg_row = (db_query(zo, "SELECT balance_floor_usd, monthly_cap_usd FROM pace_config WHERE id = 1") or [{}])[0]
    balance_floor = Decimal(str(cfg_row.get("balance_floor_usd") or "25.00"))
    monthly_cap = Decimal(str(cfg_row.get("monthly_cap_usd") or "75.00"))

    # Tripwire 1: native billing exhaustion event
    if "credit_exhausted" in event_type or "credit_low" in event_type:
        paused = [] if dry_run else _pause_lane(zo, None, f"Billing event: {event_type}")
        return {"ok": True, "allowed": False, "tripped": True, "tripwire": "billing_event", "event_type": event_type, "paused_schedules": paused}

    # Tripwire 2: balance floor check
    remaining_usd: Decimal | None = None
    auto_recharge: str | None = None
    try:
        bal = zo_call(zo, "zo.billing.get_credit_balance", {"workspace_id": WORKSPACE_ID})
        auto_recharge = bal.get("auto_recharge_state")
        credit = bal.get("credit") or {}
        if credit.get("status") == "available":
            remaining_usd = _extract_amount(credit.get("remaining"))
    except Exception:
        remaining_usd = None

    if remaining_usd is not None and remaining_usd < balance_floor:
        reason = f"Credit remaining ${remaining_usd:.2f} < floor ${balance_floor:.2f}"
        paused = [] if dry_run else _pause_lane(zo, None, reason)
        return {"ok": True, "allowed": False, "tripped": True, "tripwire": "balance_floor", "remaining_usd": str(remaining_usd), "paused_schedules": paused}

    # Tripwire 3: month-to-date metered spend cap (auto-recharge-safe)
    mtd_cost = Decimal("0")
    usage_checked = False
    try:
        now = datetime.now(timezone.utc)
        month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
        end_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        usage = zo_call(
            zo,
            "zo.billing.summarize_usage",
            {"workspace_id": WORKSPACE_ID, "period": {"start": month_start, "end": end_iso}, "group_by": ["product"]},
        )
        usage_checked = True
        for row in usage.get("rows") or usage.get("groups") or []:
            amt = _extract_amount(row.get("recorded_cost") or row.get("total_cost"))
            if amt is not None:
                mtd_cost += amt
        if mtd_cost == Decimal("0"):
            top = _extract_amount(usage.get("recorded_cost") or usage.get("total_cost"))
            if top is not None:
                mtd_cost = top
    except Exception:
        pass

    if usage_checked and mtd_cost > monthly_cap:
        reason = f"Month-to-date metered spend ${mtd_cost:.2f} > cap ${monthly_cap:.2f}"
        paused = [] if dry_run else _pause_lane(zo, None, reason)
        return {"ok": True, "allowed": False, "tripped": True, "tripwire": "monthly_spend_cap", "mtd_cost_usd": str(mtd_cost), "paused_schedules": paused}

    # Tripwire 4: per-lane consecutive failure streak >= 3 (blast-radius isolated!)
    streaks = db_query(zo, "SELECT lane, consecutive_fails, paused, last_error_summary FROM failure_streaks")
    tripped_lanes = [s for s in streaks if int(s["consecutive_fails"]) >= 3 and (not target_lane or s["lane"] == target_lane)]
    if tripped_lanes:
        first = tripped_lanes[0]
        lane_name = str(first["lane"])
        reason = f"Lane `{lane_name}` hit {first['consecutive_fails']} consecutive failures ({first.get('last_error_summary') or 'see logs'})"
        if not dry_run:
            _pause_lane(zo, lane_name, reason, create_task=not bool(first.get("paused")))
        return {
            "ok": True,
            "allowed": False,
            "tripped": True,
            "tripwire": "failure_streak",
            "lane": lane_name,
            "consecutive_fails": first["consecutive_fails"],
        }

    return {
        "ok": True,
        "allowed": True,
        "tripped": False,
        "remaining_usd": f"{remaining_usd:.2f}" if remaining_usd is not None else None,
        "balance_floor_usd": f"{balance_floor:.2f}",
        "auto_recharge_state": auto_recharge,
        "mtd_cost_usd": f"{mtd_cost:.2f}" if usage_checked else None,
        "monthly_cap_usd": f"{monthly_cap:.2f}",
    }
