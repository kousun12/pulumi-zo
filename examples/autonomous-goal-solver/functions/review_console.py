"""Authenticated read-only Live Review Console ASGI Function (`solver-review-console`).

Serves goal status, scores, adaptive compute profiles, locked decisions, and recent
attempts straight from Postgres without waking any worker machine.
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = CFG["database_id"]
STACK_NAME: str = CFG.get("stack_name", "dev")
PRIMARY_MODEL: str = CFG.get("primary_model", "zo:google/gemini-4-neon")
VERIFIER_MODEL: str = CFG.get("verifier_model", PRIMARY_MODEL)
KB_ROOT: str = CFG.get("kb_root", "/workspace/GoalSolver")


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
    ctrl = db_query(zo, "select state, reason, updated_at from solver_control where id = 1")
    goals = db_query(
        zo,
        """
        select goal_id, title, mode, status, round, max_rounds, stagnation_count,
               active_profile, desired_profile, best_score, brief_path, updated_at
        from goals
        order by updated_at desc
        limit 50
        """,
    )
    locks = db_query(
        zo,
        "select goal_id, rule, source, created_at from locked_decisions order by id desc limit 40",
    )
    attempts = db_query(
        zo,
        """
        select attempt_id, goal_id, round, mode, compute_profile, score, passed, debrief, created_at
        from attempts
        order by created_at desc
        limit 30
        """,
    )
    return {
        "ok": True,
        "stack": STACK_NAME,
        "control": ctrl[0] if ctrl else {"state": "active"},
        "primary_model": PRIMARY_MODEL,
        "verifier_model": VERIFIER_MODEL,
        "kb_root": KB_ROOT,
        "counts": {
            "total": len(goals),
            "passed": sum(1 for g in goals if g.get("status") == "passed"),
            "running": sum(1 for g in goals if g.get("status") == "running"),
            "queued": sum(1 for g in goals if g.get("status") == "queued"),
            "needs_human": sum(1 for g in goals if g.get("status") == "needs_human"),
        },
        "goals": goals,
        "locked_decisions": locks,
        "attempts": attempts,
    }


def render_html(state: dict[str, Any]) -> str:
    esc = html.escape
    counts = state["counts"]
    ctrl_state = str((state.get("control") or {}).get("state") or "active")

    goal_rows = []
    for g in state["goals"]:
        st = str(g.get("status") or "queued")
        cls = "ok" if st == "passed" else ("run" if st == "running" else ("err" if st == "needs_human" else "muted"))
        profile = esc(str(g.get("active_profile") or g.get("desired_profile") or "pending"))
        goal_rows.append(
            f"""<tr>
              <td><strong>{esc(str(g.get('goal_id')))}</strong><div class="sub">{esc(str(g.get('title')))}</div></td>
              <td><code>{esc(str(g.get('mode')))}</code></td>
              <td><span class="badge {cls}">{esc(st)}</span></td>
              <td>{esc(str(g.get('round')))} / {esc(str(g.get('max_rounds')))}</td>
              <td><code>{profile}</code></td>
              <td>{float(g.get('best_score') or 0):.1f}</td>
              <td>{esc(str(g.get('stagnation_count') or 0))}</td>
            </tr>"""
        )

    table_body = (
        "\n".join(goal_rows)
        if goal_rows
        else '<tr><td colspan="7" class="empty">No goals submitted yet. Call <code>solver-controller</code> with <code>action="submit_goal"</code> or ask your Goal Lead Agent!</td></tr>'
    )

    lock_items = "\n".join(
        f"<li><code>{esc(str(l['goal_id']))}</code> ({esc(str(l['source']))}): {esc(str(l['rule']))}</li>"
        for l in state["locked_decisions"][:15]
    ) or '<li class="sub">No locked decisions recorded yet.</li>'

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Autonomous Goal Solver — Live Review Console</title>
  <style>
    :root {{ --bg:#0b1020; --panel:#121933; --border:#233059; --text:#e7ecf7; --muted:#95a3c7; --ok:#10b981; --run:#f59e0b; --err:#ef4444; --accent:#818cf8; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }}
    .wrap {{ max-width:1040px; margin:0 auto; padding:32px 20px 64px; }}
    header {{ display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--border); padding-bottom:18px; margin-bottom:24px; }}
    h1 {{ margin:0; font-size:22px; letter-spacing:-0.02em; }}
    .sub {{ font-size:12.5px; color:var(--muted); }}
    .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-bottom:24px; }}
    .kpi {{ background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }}
    .kpi .k {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }}
    .kpi .v {{ font-size:24px; font-weight:700; margin-top:4px; }}
    .panel {{ background:var(--panel); border:1px solid var(--border); border-radius:14px; padding:18px 20px; margin-bottom:18px; }}
    table {{ width:100%; border-collapse:collapse; font-size:13.5px; }}
    th, td {{ text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); }}
    th {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }}
    code {{ background:#0b1020; padding:2px 6px; border-radius:6px; color:#c7d2fe; font-size:12px; }}
    .badge {{ font-size:11px; font-weight:700; padding:3px 8px; border-radius:999px; text-transform:uppercase; }}
    .badge.ok {{ background:rgba(16,185,129,.2); color:#6ee7b7; }}
    .badge.run {{ background:rgba(245,158,11,.2); color:#fcd34d; }}
    .badge.err {{ background:rgba(239,68,68,.2); color:#fca5a5; }}
    .badge.muted {{ background:rgba(148,163,184,.18); color:#cbd5e1; }}
    .empty {{ text-align:center; padding:28px 12px; color:var(--muted); }}
    ul {{ margin:8px 0 0; padding-left:20px; font-size:13.5px; }}
    a {{ color:#a5b4fc; text-decoration:none; font-size:13px; margin-left:14px; }}
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Autonomous Goal Solver &mdash; Live Review Console</h1>
        <div class="sub">Stack <code>{esc(STACK_NAME)}</code> &middot; Control: <code>{esc(ctrl_state)}</code> &middot; Primary: <code>{esc(PRIMARY_MODEL)}</code> &middot; Verifier: <code>{esc(VERIFIER_MODEL)}</code></div>
      </div>
      <div><a href="/api/status">/api/status</a><a href="/healthz">/healthz</a></div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="k">Total Goals</div><div class="v">{counts["total"]}</div></div>
      <div class="kpi"><div class="k">Passed</div><div class="v" style="color:var(--ok)">{counts["passed"]}</div></div>
      <div class="kpi"><div class="k">Running</div><div class="v" style="color:var(--run)">{counts["running"]}</div></div>
      <div class="kpi"><div class="k">Queued</div><div class="v">{counts["queued"]}</div></div>
      <div class="kpi"><div class="k">Needs Human</div><div class="v" style="color:var(--err)">{counts["needs_human"]}</div></div>
    </section>

    <section class="panel">
      <h2 style="margin:0 0 12px;font-size:15px">Goals &amp; Adaptive Compute State</h2>
      <table>
        <thead><tr><th>Goal</th><th>Mode</th><th>Status</th><th>Round</th><th>Compute</th><th>Best Score</th><th>Stalls</th></tr></thead>
        <tbody>{table_body}</tbody>
      </table>
    </section>

    <section class="panel">
      <h2 style="margin:0 0 8px;font-size:15px">Recent Locked Decisions (Do-Not-Regress Wins)</h2>
      <ul>{lock_items}</ul>
    </section>
  </div>
</body>
</html>"""


async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
    path = (scope.get("path") or "/").rstrip("/") or "/"
    if path == "/healthz":
        body = json.dumps({"ok": True, "stack": STACK_NAME}).encode("utf-8")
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
