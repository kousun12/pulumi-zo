"""Live Incident Triage Console ASGI Function (`triage-console`).

Read-only Zo Website backend backed by Postgres 18 (`policy_zo_database_query`).
Reads stack banner & topology metadata from Pulumi-managed `runtime_config.json`.

Routes:
  GET /            Interactive HTML Incident Triage & Pulumi Topology Console
  GET /api/status  Live Postgres incidents + stack metadata JSON
  GET /healthz     Lightweight liveness check
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

RUNTIME_CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = RUNTIME_CFG["database_id"]
STACK_NAME: str = RUNTIME_CFG.get("stack_name", "dev")
BANNER_TEXT: str = RUNTIME_CFG.get("banner_text", "v1 — Provisioned via @zo/pulumi")
AGENT_MODEL: str = RUNTIME_CFG.get("agent_model", "zo:openai/gpt-6-luna")
EVENT_TYPE: str = RUNTIME_CFG.get("event_type", "incident.reported@v1")


def db_query(zo: Any, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={
            "action": "zo.database.query",
            "input": {"database_id": DATABASE_ID, "sql": sql, "params": params or []},
            "options": {"version": 1},
        },
    )
    res = resp.get("result") or {}
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, r)) for r in first.get("rows", [])]


def load_state(zo: Any) -> dict[str, Any]:
    incidents = db_query(
        zo,
        """
        select incident_id, service, severity, summary, status, root_cause,
               recommended_actions, agent_session_id, created_at, updated_at
        from incidents
        order by updated_at desc
        limit 50
        """,
    )
    for row in incidents:
        acts = row.get("recommended_actions")
        if isinstance(acts, str):
            try:
                row["recommended_actions"] = json.loads(acts)
            except Exception:
                row["recommended_actions"] = []

    audit = db_query(
        zo,
        """
        select id, incident_id, stage, detail, created_at
        from triage_audit
        order by id desc
        limit 30
        """,
    )
    return {
        "ok": True,
        "stack": STACK_NAME,
        "banner": BANNER_TEXT,
        "agent_model": AGENT_MODEL,
        "event_type": EVENT_TYPE,
        "database_id": DATABASE_ID,
        "counts": {
            "total": len(incidents),
            "triaged": sum(1 for r in incidents if r.get("status") == "triaged"),
            "analyzing": sum(1 for r in incidents if r.get("status") == "analyzing"),
            "failed": sum(1 for r in incidents if r.get("status") == "failed"),
        },
        "incidents": incidents,
        "audit": audit,
    }


def render_html(state: dict[str, Any]) -> str:
    esc = html.escape
    counts = state["counts"]
    cards: list[str] = []

    for inc in state["incidents"]:
        sev = str(inc.get("severity") or "SEV3").upper()
        sev_cls = "sev1" if "1" in sev or "CRIT" in sev else ("sev2" if "2" in sev or "HIGH" in sev else "sev3")
        status = str(inc.get("status") or "unknown")
        st_cls = "st-ok" if status == "triaged" else ("st-run" if status == "analyzing" else "st-err")
        acts = inc.get("recommended_actions") or []
        act_items = "".join(f"<li>{esc(str(a))}</li>" for a in acts) or "<li>Pending analysis...</li>"
        sess = esc(str(inc.get("agent_session_id") or "—"))

        cards.append(
            f"""
            <article class="card">
              <div class="card-head">
                <div class="row-left">
                  <span class="badge {sev_cls}">{esc(sev)}</span>
                  <strong>{esc(str(inc.get("incident_id")))}</strong>
                  <span class="svc">{esc(str(inc.get("service")))}</span>
                </div>
                <span class="badge {st_cls}">{esc(status)}</span>
              </div>
              <p class="summary">{esc(str(inc.get("summary")))}</p>
              <div class="verdict">
                <div class="label">AI Root-Cause Hypothesis</div>
                <p>{esc(str(inc.get("root_cause") or "Analyzing..."))}</p>
                <div class="label">Recommended Runbook Actions</div>
                <ol>{act_items}</ol>
              </div>
              <div class="meta">
                <span>Agent Session: <code>{sess}</code></span>
                <span>Updated: {esc(str(inc.get("updated_at") or ""))}</span>
              </div>
            </article>
            """
        )

    cards_html = "\n".join(cards) if cards else '<div class="empty">No incidents dispatched yet. Run <code>zo event dispatch</code> to trigger the Pulumi-deployed pipeline!</div>'

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Pulumi × Zo — Live Incident Triage Console</title>
  <style>
    :root {{ --bg:#0b1020; --panel:#121933; --border:#233059; --text:#e7ecf7; --muted:#95a3c7; --accent:#6366f1; --ok:#10b981; --warn:#f59e0b; --err:#ef4444; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }}
    .wrap {{ max-width:960px; margin:0 auto; padding:32px 20px 64px; }}
    header {{ display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; border-bottom:1px solid var(--border); padding-bottom:20px; margin-bottom:24px; }}
    h1 {{ margin:0; font-size:22px; letter-spacing:-0.02em; }}
    .banner {{ display:inline-block; margin-top:6px; padding:4px 10px; border-radius:999px; background:rgba(99,102,241,.18); border:1px solid rgba(99,102,241,.5); color:#c7d2fe; font-size:12px; font-weight:600; }}
    .links a {{ color:#a5b4fc; text-decoration:none; font-size:13px; margin-left:14px; }}
    .links a:hover {{ text-decoration:underline; }}
    .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:24px; }}
    .kpi {{ background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }}
    .kpi .k {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }}
    .kpi .v {{ font-size:24px; font-weight:700; margin-top:4px; }}
    .topo {{ background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px 16px; margin-bottom:24px; font-size:13px; color:var(--muted); }}
    .topo code {{ color:#e0e7ff; background:#0b1020; padding:2px 6px; border-radius:6px; }}
    .card {{ background:var(--panel); border:1px solid var(--border); border-radius:14px; padding:18px 20px; margin-bottom:16px; }}
    .card-head {{ display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:10px; }}
    .row-left {{ display:flex; align-items:center; gap:8px; flex-wrap:wrap; }}
    .svc {{ color:var(--muted); font-size:13px; }}
    .badge {{ font-size:11px; font-weight:700; padding:3px 8px; border-radius:999px; text-transform:uppercase; letter-spacing:.04em; }}
    .sev1 {{ background:rgba(239,68,68,.2); color:#fca5a5; border:1px solid rgba(239,68,68,.4); }}
    .sev2 {{ background:rgba(245,158,11,.2); color:#fcd34d; border:1px solid rgba(245,158,11,.4); }}
    .sev3 {{ background:rgba(99,102,241,.2); color:#c7d2fe; border:1px solid rgba(99,102,241,.4); }}
    .st-ok {{ background:rgba(16,185,129,.2); color:#6ee7b7; border:1px solid rgba(16,185,129,.4); }}
    .st-run {{ background:rgba(245,158,11,.2); color:#fcd34d; border:1px solid rgba(245,158,11,.4); }}
    .st-err {{ background:rgba(239,68,68,.2); color:#fca5a5; border:1px solid rgba(239,68,68,.4); }}
    .summary {{ margin:0 0 12px; font-size:15px; }}
    .verdict {{ background:#0d1326; border:1px solid #1e294d; border-radius:10px; padding:12px 14px; }}
    .verdict .label {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:#818cf8; font-weight:700; margin-top:6px; }}
    .verdict .label:first-child {{ margin-top:0; }}
    .verdict p {{ margin:4px 0 10px; font-size:14px; }}
    .verdict ol {{ margin:6px 0 0; padding-left:20px; font-size:13.5px; color:#cbd5e1; }}
    .meta {{ display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; margin-top:12px; font-size:12px; color:var(--muted); }}
    .meta code {{ color:#cbd5e1; }}
    .empty {{ text-align:center; padding:42px 20px; background:var(--panel); border:1px dashed var(--border); border-radius:14px; color:var(--muted); }}
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Pulumi &times; Zo &mdash; Autonomous Incident Triage Console</h1>
        <span class="banner">{esc(BANNER_TEXT)}</span>
      </div>
      <div class="links">
        <a href="/api/status">/api/status</a>
        <a href="/healthz">/healthz</a>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="k">Total Incidents</div><div class="v">{counts["total"]}</div></div>
      <div class="kpi"><div class="k">Triaged by Agent</div><div class="v" style="color:var(--ok)">{counts["triaged"]}</div></div>
      <div class="kpi"><div class="k">In Flight</div><div class="v" style="color:var(--warn)">{counts["analyzing"]}</div></div>
      <div class="kpi"><div class="k">Stack</div><div class="v" style="font-size:18px">{esc(STACK_NAME)}</div></div>
    </section>

    <section class="topo">
      <strong>Live Declarative Graph:</strong>
      <code>{esc(EVENT_TYPE)}</code> &rarr; Subscription &rarr; Durable Workflow &rarr;
      <code>triage-store</code> (Postgres <code>{esc(DATABASE_ID)}</code>) &rarr;
      <code>Incident Triage Analyst</code> (<code>{esc(AGENT_MODEL)}</code> + Knowledge Runbook) &rarr;
      Live <code>ZoWebsite</code>
    </section>

    <main>{cards_html}</main>
  </div>
</body>
</html>"""


async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
    path = (scope.get("path") or "/").rstrip("/") or "/"
    if path == "/healthz":
        body = json.dumps({"ok": True, "banner": BANNER_TEXT, "stack": STACK_NAME}).encode("utf-8")
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json; charset=utf-8")]})
        await send({"type": "http.response.body", "body": body})
        return

    zo = scope["state"]["zo"].zo
    state = load_state(zo)
    if path == "/api/status":
        body = json.dumps(state, indent=2, default=str).encode("utf-8")
        ctype = b"application/json; charset=utf-8"
    else:
        body = render_html(state).encode("utf-8")
        ctype = b"text/html; charset=utf-8"

    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", ctype)]})
    await send({"type": "http.response.body", "body": body})
