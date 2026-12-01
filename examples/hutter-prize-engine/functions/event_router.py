"""Zero-LLM generic_envelope event router (`hutter-event-router`).

Forwards watchdog schedule ticks and package-promotion notifications to the
portfolio-watchdog Workflow without spending any model tokens.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WATCHDOG_WORKFLOW_ID: str = CFG["watchdog_workflow_id"]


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
    event_id = str(envelope.get("id") or "tick")
    run = zo_call(
        zo,
        "zo.workflow.invoke",
        {
            "workflow_id": WATCHDOG_WORKFLOW_ID,
            "input": {"trigger_type": event_type, "trigger_id": event_id},
        },
    )
    return {"ok": True, "event_type": event_type, "workflow_run_id": run.get("id") if isinstance(run, dict) else None}
