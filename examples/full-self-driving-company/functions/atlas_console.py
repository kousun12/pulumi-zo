"""Authenticated Live Company Atlas & Command Console (`atlas-console`).

Read-only ASGI Function over `company-core` Postgres. Serves:
  - `/`           — Braun-styled live HTML overview, pace bounds, factory queue,
                    anonymized triage signals, growth review desk, and the
                    Live Authority Proof Matrix (`authority_audit_log`).
  - `/api/state`  — Full JSON snapshot (zero VMs woken on read).
  - `/healthz`    — Lightweight readiness probe.
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
CORE_DB_ID: str = CFG["core_database_id"]
STACK_NAME: str = CFG.get("stack_name", "dev")
KB_ROOT: str = CFG.get("kb_root", "/workspace/SelfDrivingCompany")
DATAROOM_URL: str = CFG.get("dataroom_url", "")


def db_query(zo: Any, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={
            "action": "zo.database.query",
            "input": {"database_id": CORE_DB_ID, "sql": sql, "params": params or []},
            "options": {"version": 1},
        },
    )
    res = resp.get("result") or {}
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def load_state(zo: Any) -> dict[str, Any]:
    pace = (db_query(zo, "SELECT * FROM pace_config WHERE id = 1") or [{}])[0]
    lock = (db_query(zo, "SELECT * FROM release_lock WHERE id = 1") or [{}])[0]
    budgets = db_query(zo, "SELECT tag, lane, monthly_cap_usd, paused, pause_reason FROM department_budgets ORDER BY lane")
    specs = db_query(
        zo,
        "SELECT spec_id, title, lane, status, left(locked_sections_sha256, 12) AS spec_hash, approved_by, updated_at FROM change_specs ORDER BY updated_at DESC LIMIT 20",
    )
    releases = db_query(
        zo,
        "SELECT release_id, step_id, left(commit_sha, 10) AS sha, status, watch_verdict, created_at FROM releases ORDER BY created_at DESC LIMIT 15",
    )
    signals = db_query(
        zo,
        "SELECT signal_id, account_tier, category, area, summary, churn_risk, reproducible, routed_lane, created_at FROM feedback_signals ORDER BY created_at DESC LIMIT 20",
    )
    drafts = db_query(
        zo,
        "SELECT draft_id, kind, title, status, approved_by, left(draft_sha256, 12) AS hash, published_ref FROM growth_drafts ORDER BY created_at DESC LIMIT 15",
    )
    probes = db_query(
        zo,
        """
        SELECT probe_run_id, probe_name, caller_role, target_resource, attempted_action,
               expected_outcome, actual_outcome, passed, http_status, checked_at
        FROM authority_audit_log
        ORDER BY checked_at DESC, probe_name ASC
        LIMIT 24
        """,
    )
    metrics = (
        db_query(
            zo,
            "SELECT run_id, as_of_date::text AS as_of_date, status, metrics_json, created_at FROM metrics_catalog_runs ORDER BY created_at DESC LIMIT 1",
        )
        or [None]
    )[0]
    return {
        "ok": True,
        "stack": STACK_NAME,
        "kb_root": KB_ROOT,
        "dataroom_url": DATAROOM_URL,
        "pace_config": pace,
        "release_lock": lock,
        "budgets": budgets,
        "specs": specs,
        "releases": releases,
        "signals": signals,
        "growth_drafts": drafts,
        "authority_probes": probes,
        "latest_metrics": metrics,
    }


def render_html(state: dict[str, Any]) -> str:
    e = html.escape
    lock = state.get("release_lock") or {}
    pace = state.get("pace_config") or {}
    probes = state.get("authority_probes") or []
    passed_cnt = sum(1 for p in probes if p.get("passed"))
    halted = bool(lock.get("pipeline_paused"))

    spec_rows = "".join(
        f"<tr><td><code>{e(str(s['spec_id']))}</code></td><td>{e(str(s['title']))}</td>"
        f"<td><code>{e(str(s['lane']))}</code></td><td><span class='chip'>{e(str(s['status']))}</span></td>"
        f"<td><code>{e(str(s['spec_hash']))}</code></td></tr>"
        for s in state["specs"]
    ) or "<tr><td colspan='5' class='muted'>No specs pinned yet. Run <code>./scripts/verify.sh</code> to seed and prove.</td></tr>"

    probe_rows = "".join(
        f"<tr><td><strong>{e(str(p['probe_name']))}</strong></td><td><code>{e(str(p['caller_role']))}</code></td>"
        f"<td><code>{e(str(p['target_resource']))}</code></td><td><code>{e(str(p['attempted_action']))}</code></td>"
        f"<td><code>{e(str(p['expected_outcome']))}</code></td>"
        f"<td><span class='chip {'ok' if p.get('passed') else 'err'}'>{'PASS' if p.get('passed') else 'BREACH'} ({e(str(p.get('http_status') or p.get('actual_outcome')))})</span></td></tr>"
        for p in probes
    ) or "<tr><td colspan='6' class='muted'>No authority probes recorded yet.</td></tr>"

    sig_rows = "".join(
        f"<tr><td><code>{e(str(s['category']))}</code></td><td>{e(str(s['area']))}</td>"
        f"<td>{e(str(s['account_tier']))}</td><td>{e(str(s['summary']))}</td></tr>"
        for s in state["signals"]
    ) or "<tr><td colspan='4' class='muted'>No anonymized feedback signals yet.</td></tr>"

    draft_rows = "".join(
        f"<tr><td><code>{e(str(d['kind']))}</code></td><td>{e(str(d['title']))}</td>"
        f"<td><span class='chip'>{e(str(d['status']))}</span></td><td><code>{e(str(d['hash']))}</code></td>"
        f"<td>{e(str(d.get('approved_by') or 'pending'))}</td></tr>"
        for d in state["growth_drafts"]
    ) or "<tr><td colspan='5' class='muted'>No staged growth drafts yet.</td></tr>"

    dr_link = f"<a href='{e(DATAROOM_URL)}' target='_blank' rel='noreferrer'>Investor Data Room ↗</a>" if DATAROOM_URL else ""

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Company Atlas · {e(STACK_NAME)}</title>
<style>
  :root {{ --bg:#F3F2EE; --surface:#FAF9F6; --sunk:#EAE8E1; --ink:#141413; --muted:#5E5C55; --rule:#D5D2C9; --signal:#E5481F; --ok:#0F6A39; --err:#BC3511; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif; background:var(--bg); color:var(--ink); line-height:1.5; }}
  main {{ max-width:1120px; margin:0 auto; padding:2rem 1.5rem 4rem; }}
  header {{ display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:1rem; border-bottom:2px solid var(--ink); padding-bottom:1rem; margin-bottom:1.5rem; }}
  .badge {{ font-family:ui-monospace,Menlo,monospace; font-size:.72rem; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }}
  h1 {{ margin:.25rem 0 0; font-size:1.7rem; letter-spacing:-.02em; }}
  nav a {{ font-family:ui-monospace,Menlo,monospace; font-size:.78rem; color:var(--ink); text-decoration:none; margin-left:1rem; border-bottom:1px solid var(--rule); }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); border-top:1px solid var(--rule); border-left:1px solid var(--rule); margin-bottom:1.75rem; }}
  .kpi {{ background:var(--surface); border-right:1px solid var(--rule); border-bottom:1px solid var(--rule); padding:.9rem 1rem; }}
  .kpi .k {{ font-family:ui-monospace,Menlo,monospace; font-size:.7rem; text-transform:uppercase; letter-spacing:.07em; color:var(--muted); }}
  .kpi .v {{ font-size:1.25rem; font-weight:600; margin-top:.2rem; }}
  section {{ margin-bottom:1.75rem; }}
  h2 {{ font-size:.98rem; text-transform:uppercase; letter-spacing:.06em; font-family:ui-monospace,Menlo,monospace; margin:0 0 .6rem; color:var(--muted); }}
  .tbl {{ background:var(--surface); border:1px solid var(--rule); overflow-x:auto; }}
  table {{ width:100%; border-collapse:collapse; font-size:.88rem; }}
  th, td {{ text-align:left; padding:.6rem .8rem; border-bottom:1px solid var(--rule); vertical-align:top; }}
  th {{ font-family:ui-monospace,Menlo,monospace; font-size:.7rem; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); background:var(--sunk); }}
  tr:last-child td {{ border-bottom:0; }}
  code {{ font-family:ui-monospace,Menlo,monospace; font-size:.82em; }}
  .chip {{ display:inline-block; font-family:ui-monospace,Menlo,monospace; font-size:.72rem; padding:.1rem .45rem; border:1px solid var(--rule); background:var(--sunk); }}
  .chip.ok {{ color:var(--ok); border-color:var(--ok); }}
  .chip.err {{ color:var(--err); border-color:var(--err); }}
  .muted {{ color:var(--muted); }}
</style>
</head>
<body>
<main>
  <header>
    <div>
      <div class="badge">Full Self-Driving Company · Live Atlas ({e(STACK_NAME)})</div>
      <h1>Operations &amp; Provable Authority Console</h1>
    </div>
    <nav>
      <a href="/api/state">/api/state</a>
      <a href="/healthz">/healthz</a>
      {dr_link}
    </nav>
  </header>

  <div class="kpis">
    <div class="kpi"><div class="k">Release Line</div><div class="v" style="color:{'var(--err)' if halted else 'var(--ok)'}">{'HALTED' if halted else 'READY'}</div></div>
    <div class="kpi"><div class="k">Authority Probes</div><div class="v">{passed_cnt} / {len(probes)} PASS</div></div>
    <div class="kpi"><div class="k">Pinned Specs</div><div class="v">{len(state['specs'])}</div></div>
    <div class="kpi"><div class="k">Monthly Cap / Floor</div><div class="v">${e(str(pace.get('monthly_cap_usd', 75)))} / ${e(str(pace.get('balance_floor_usd', 25)))}</div></div>
    <div class="kpi"><div class="k">Retry / Slot Bounds</div><div class="v">&le;{e(str(pace.get('max_retries_per_step', 3)))} / &le;{e(str(pace.get('max_coder_slots', 2)))}</div></div>
  </div>

  <section>
    <h2>01 · Provable Authority Matrix (Cedar forbid negative probes)</h2>
    <div class="tbl"><table>
      <thead><tr><th>Probe</th><th>Caller</th><th>Target</th><th>Action</th><th>Expected</th><th>Result</th></tr></thead>
      <tbody>{probe_rows}</tbody>
    </table></div>
  </section>

  <section>
    <h2>02 · Software Factory — Pinned Specs (SHA-256)</h2>
    <div class="tbl"><table>
      <thead><tr><th>Spec ID</th><th>Title</th><th>Lane</th><th>Status</th><th>Locked Hash</th></tr></thead>
      <tbody>{spec_rows}</tbody>
    </table></div>
  </section>

  <section>
    <h2>03 · Support &rarr; Engineering Anonymized Signals (PII stripped)</h2>
    <div class="tbl"><table>
      <thead><tr><th>Category</th><th>Area</th><th>Tier</th><th>Scrubbed Summary</th></tr></thead>
      <tbody>{sig_rows}</tbody>
    </table></div>
  </section>

  <section>
    <h2>04 · Growth Editorial Review Desk (Human approval hash required)</h2>
    <div class="tbl"><table>
      <thead><tr><th>Kind</th><th>Title</th><th>Status</th><th>Draft Hash</th><th>Approved By</th></tr></thead>
      <tbody>{draft_rows}</tbody>
    </table></div>
  </section>
</main>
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
    if path == "/api/state":
        body = json.dumps(state, indent=2, default=str).encode("utf-8")
        ctype = b"application/json; charset=utf-8"
    else:
        body = render_html(state).encode("utf-8")
        ctype = b"text/html; charset=utf-8"

    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", ctype)]})
    await send({"type": "http.response.body", "body": body})
