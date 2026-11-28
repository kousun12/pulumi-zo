"""Read-only Analytics Dashboard ASGI Function (`analytics-dashboard`)."""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = CFG["database_id"]
DEFS_PATH: str = CFG.get("definitions_path", "/workspace/DataKnowledge/DEFINITIONS.md")


def db_query(zo: Any, sql: str) -> list[dict[str, Any]]:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={"action": "zo.database.query", "input": {"database_id": DATABASE_ID, "sql": sql, "params": []}, "options": {"version": 1}},
    )
    first = ((resp.get("result") or {}).get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, r)) for r in first.get("rows", [])]


async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
    zo = scope["state"]["zo"].zo
    metrics = db_query(zo, "select metric_date, metric_key, metric_value, definition_ref, checked_at from daily_metrics order by metric_date desc, metric_key asc limit 30")
    checks = db_query(zo, "select check_name, status, summary, ran_at from data_quality_runs order by id desc limit 15")
    path = (scope.get("path") or "/").rstrip("/") or "/"

    if path == "/api/metrics":
        body = json.dumps({"ok": True, "definitions_path": DEFS_PATH, "metrics": metrics, "checks": checks}, default=str).encode("utf-8")
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json; charset=utf-8")]})
        await send({"type": "http.response.body", "body": body})
        return

    esc = html.escape
    cards = "".join(
        f'<div class="card"><div class="k">{esc(str(m["metric_key"]))}</div>'
        f'<div class="v">{esc(str(m["metric_value"]))}</div>'
        f'<div class="ref">Source: <code>{esc(str(m["definition_ref"]))}</code> &middot; {esc(str(m["metric_date"]))}</div></div>'
        for m in metrics
    )
    page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Governed Analytics Dashboard</title>
<style>
  body {{ margin:0; font-family:ui-sans-serif,system-ui,sans-serif; background:#0b1220; color:#e5ecf6; }}
  .wrap {{ max-width:900px; margin:0 auto; padding:36px 20px; }}
  h1 {{ margin:0 0 8px; font-size:24px; }}
  p {{ margin:0 0 24px; color:#94a3b8; font-size:14px; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:14px; }}
  .card {{ background:#111c33; border:1px solid #223254; border-radius:12px; padding:18px; }}
  .k {{ font-size:12px; text-transform:uppercase; letter-spacing:.06em; color:#94a3b8; }}
  .v {{ font-size:28px; font-weight:700; margin:6px 0; color:#38bdf8; }}
  .ref {{ font-size:12px; color:#94a3b8; }}
  code {{ color:#bae6fd; }}
</style></head>
<body><div class="wrap">
  <h1>Governed Analytics Dashboard</h1>
  <p>Every figure below traces back to agreed metric definitions in <code>{esc(DEFS_PATH)}</code>. <a href="/api/metrics" style="color:#7dd3fc">JSON API</a></p>
  <div class="grid">{cards}</div>
</div></body></html>"""
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/html; charset=utf-8")]})
    await send({"type": "http.response.body", "body": page.encode("utf-8")})
