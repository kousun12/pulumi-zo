"""Zero-LLM generic_envelope router (`solver-event-router`).

Forwards round settlement events and watchdog schedule ticks to `solver-controller`
without spending a single model token.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
CONTROLLER_FUNCTION_ID: str = CFG["controller_function_id"]


def handler(envelope: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    event_type = str(envelope.get("type") or "")
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={
            "action": "zo.function.invoke",
            "input": {
                "function_id": CONTROLLER_FUNCTION_ID,
                "input": {"action": "reconcile_and_dispatch"},
            },
            "options": {"version": 1},
        },
    )
    return {"ok": True, "routed_event": event_type, "result": resp.get("result") if isinstance(resp, dict) else resp}
