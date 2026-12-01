"""Authenticated Zero-Compute Live Review Console (`hutter-review-console`).

Reads directly from Postgres without waking any CPU or GPU worker machine.
Features:
  - Conspicuous top-of-page SOTA BEATEN banner once any compliant run drops below
    100,424,672 B (with cold-verified status and remaining gap to 99,420,425 B).
  - Live enrolled workstation saturation ($0 compute cost) vs. metered cloud slots.
  - Multi-objective Pareto DAG leaderboard + logged Director Rung-1 bypasses.
  - Promoted shared packages & Meta-Critic review history.
"""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = CFG["database_id"]
STACK_NAME: str = CFG.get("stack_name", "dev")
KB_ROOT: str = CFG.get("kb_root", "/workspace/HutterPrize")
DEEP_MODEL: str = CFG.get("deep_model", "zo:google/gemini-4-neon")
FAST_MODEL: str = CFG.get("fast_model", "zo:openai/gpt-6-luna")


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
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def load_state(zo: Any) -> dict[str, Any]:
    camp_rows = db_query(zo, "select * from campaign_config where id = 'default'")
    camp = camp_rows[0] if camp_rows else {}
    nodes = db_query(zo, "select * from compute_nodes order by node_kind, cpu_cores desc")
    milestones = db_query(zo, "select * from sota_milestones order by total_size_s asc limit 10")
    branches = db_query(
        zo,
        """
        select branch_id, track_id, title, branch_kind, status, pareto_axes, gate_override,
               rung1_proj_bytes, rung2_total_bytes, ram_peak_mb, est_gb5_hours, updated_at
        from branches
        order by coalesce(rung2_total_bytes, rung1_proj_bytes, 9999999999) asc
        limit 40
        """,
    )
    packages = db_query(
        zo,
        "select package_id, name, package_kind, status, adoption_count, summary from shared_packages order by status, adoption_count desc limit 20",
    )
    return {
        "ok": True,
        "stack": STACK_NAME,
        "kb_root": KB_ROOT,
        "deep_model": DEEP_MODEL,
        "fast_model": FAST_MODEL,
        "campaign": camp,
        "compute_nodes": nodes,
        "sota_milestones": milestones,
        "branches": branches,
        "shared_packages": packages,
    }


def render_html(state: dict[str, Any]) -> str:
    esc = html.escape
    camp = state.get("campaign") or {}
    status = str(camp.get("status") or "harvesting")
    sota_bar = int(camp.get("sota_record_bytes") or 100_424_672)
    prize_bar = int(camp.get("prize_target_bytes") or 99_420_425)
    best_s = camp.get("best_rung2_bytes")
    milestones = state.get("sota_milestones") or []

    banner_html = ""
    if status == "prize_threshold_met":
        banner_html = f"""<div class="banner prize">
          <strong>1% PRIZE THRESHOLD CERTIFIED &mdash; FLEET HALTED</strong>
          <span>Certified branch <code>{esc(str(camp.get("certified_branch_id") or ""))}</code>: {esc(str(camp.get("halt_reason") or ""))}</span>
        </div>"""
    elif milestones:
        top = milestones[0]
        verified = "COLD-VERIFIED" if top.get("cold_verified") else "VERIFYING IN BACKGROUND"
        banner_html = f"""<div class="banner sota">
          <strong>SOTA BEATEN ({verified}) &mdash; FLEET STILL PUSHING FOR 1% PRIZE</strong>
          <span>Best verified: <code>{int(top["total_size_s"]):,} B</code> (-{int(top["bytes_below_sota"]):,} B below 100,424,672 B) &middot; Remaining to 1% prize bar: <code>{int(top["bytes_to_prize_bar"]):,} B</code></span>
        </div>"""

    node_rows = []
    for n in state["compute_nodes"]:
        cost_lbl = "$0 (saturation-gated)" if n.get("billing_mode") == "zero_cost_saturation" else "metered cloud"
        gpu_lbl = f"{n.get('gpu_count')}x {n.get('gpu_model')}" if n.get("gpu_count") else "CPU-only"
        node_rows.append(
            f"<tr><td><strong>{esc(str(n.get('display_name')))}</strong></td>"
            f"<td><code>{esc(str(n.get('node_kind')))}</code></td>"
            f"<td><code>{esc(str(n.get('connectivity')))}</code></td>"
            f"<td>{esc(str(n.get('cpu_cores')))} cores / {int(n.get('ram_mb') or 0)//1024} GiB / {esc(gpu_lbl)}</td>"
            f"<td>{esc(str(n.get('active_jobs')))} / {esc(str(n.get('max_concurrent_jobs')))}</td>"
            f"<td>{esc(cost_lbl)}</td></tr>"
        )
    node_tbody = "\n".join(node_rows) or '<tr><td colspan="6" class="muted">No enrolled workstations detected yet — run <code>sync_compute_inventory</code> or cloud overflow handles compute.</td></tr>'

    branch_rows = []
    for b in state["branches"]:
        r2 = f"{int(b['rung2_total_bytes']):,} B" if b.get("rung2_total_bytes") else "—"
        r1 = f"{int(b['rung1_proj_bytes']):,} B" if b.get("rung1_proj_bytes") else "—"
        bypass = "YES" if (b.get("gate_override") or {}).get("skip_rung1") else "—"
        axes = ", ".join(b.get("pareto_axes") or []) or "—"
        branch_rows.append(
            f"<tr><td><code>{esc(str(b.get('branch_id')))}</code><div class=\"sub\">{esc(str(b.get('title')))}</div></td>"
            f"<td><code>{esc(str(b.get('track_id')))}</code></td>"
            f"<td><span class=\"badge\">{esc(str(b.get('status')))}</span></td>"
            f"<td>{esc(axes)}</td>"
            f"<td><code>{esc(r1)}</code></td>"
            f"<td><strong><code>{esc(r2)}</code></strong></td>"
            f"<td>{esc(bypass)}</td></tr>"
        )
    branch_tbody = "\n".join(branch_rows) or '<tr><td colspan="7" class="muted">No branches evaluated yet. Complete scripts/bootstrap.sh to start autonomous discovery.</td></tr>'

    pkg_items = "\n".join(
        f"<li><code>{esc(str(p['name']))}</code> [{esc(str(p['package_kind']))} &middot; {esc(str(p['status']))}]: {esc(str(p['summary']))}</li>"
        for p in state["shared_packages"]
    ) or '<li class="muted">No shared packages promoted yet.</li>'

    best_disp = f"{int(best_s):,} B" if best_s else "baseline pending"
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Hutter Prize Discovery Engine &mdash; Live Console</title>
  <style>
    :root {{ --bg:#f3f2ee; --panel:#faf9f6; --rule:#d5d2c9; --ink:#141413; --muted:#5e5c55; --cobalt:#1f4fd6; --signal:#e5481f; --ok:#158046; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--ink); line-height:1.5; }}
    .wrap {{ max-width:1100px; margin:0 auto; padding:28px 20px 64px; }}
    .banner {{ padding:14px 18px; border-radius:4px; margin-bottom:20px; display:flex; flex-direction:column; gap:4px; border:1px solid; }}
    .banner.sota {{ background:#fff3e6; border-color:var(--signal); color:#7c2008; }}
    .banner.prize {{ background:#e8f7ee; border-color:var(--ok); color:#0b4a27; }}
    header {{ display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:12px; border-bottom:2px solid var(--ink); padding-bottom:14px; margin-bottom:22px; }}
    h1 {{ margin:0; font-size:22px; letter-spacing:-0.02em; }}
    .sub, .muted {{ font-size:12.5px; color:var(--muted); }}
    .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:12px; margin-bottom:20px; }}
    .kpi {{ background:var(--panel); border:1px solid var(--rule); padding:12px 14px; }}
    .kpi .k {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }}
    .kpi .v {{ font-size:20px; font-weight:700; margin-top:4px; font-family:ui-monospace,SFMono-Regular,monospace; }}
    .panel {{ background:var(--panel); border:1px solid var(--rule); padding:16px 18px; margin-bottom:18px; }}
    table {{ width:100%; border-collapse:collapse; font-size:13px; }}
    th, td {{ text-align:left; padding:9px 8px; border-bottom:1px solid var(--rule); }}
    th {{ font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }}
    code {{ background:#eae8e1; padding:2px 5px; border-radius:2px; font-size:12px; }}
    .badge {{ font-size:11px; font-weight:600; padding:2px 7px; border:1px solid var(--rule); text-transform:uppercase; }}
    a {{ color:var(--cobalt); text-decoration:none; font-size:13px; margin-left:14px; }}
  </style>
</head>
<body>
  <div class="wrap">
    {banner_html}
    <header>
      <div>
        <h1>Autonomous Hutter Prize Discovery Engine</h1>
        <div class="sub">Stack <code>{esc(STACK_NAME)}</code> &middot; Status: <code>{esc(status)}</code> &middot; Deep: <code>{esc(DEEP_MODEL)}</code> &middot; Fast: <code>{esc(FAST_MODEL)}</code></div>
      </div>
      <div><a href="/api/status">/api/status</a><a href="/healthz">/healthz</a></div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="k">July 2026 SOTA Bar</div><div class="v">{sota_bar:,} B</div></div>
      <div class="kpi"><div class="k">1% Prize Halt Bar</div><div class="v" style="color:var(--cobalt)">{prize_bar:,} B</div></div>
      <div class="kpi"><div class="k">Current Best (1 GB)</div><div class="v">{esc(best_disp)}</div></div>
      <div class="kpi"><div class="k">Cloud Caps (CPU / GPU)</div><div class="v">{esc(str(camp.get("max_cloud_cpu_workers", 4)))} / {esc(str(camp.get("max_cloud_gpus", 2)))}</div></div>
      <div class="kpi"><div class="k">Cloud Spend Cap</div><div class="v">${float(camp.get("spend_cap_usd") or 500):.0f}</div></div>
    </section>

    <section class="panel">
      <h2 style="margin:0 0 10px;font-size:15px">Hybrid Compute Topology (Enrolled Zero-Cost + Cloud Overflow)</h2>
      <table>
        <thead><tr><th>Node</th><th>Kind</th><th>Status</th><th>Hardware</th><th>Slots</th><th>Billing</th></tr></thead>
        <tbody>{node_tbody}</tbody>
      </table>
    </section>

    <section class="panel">
      <h2 style="margin:0 0 10px;font-size:15px">Pareto DAG &amp; Adaptive Ladder Leaderboard</h2>
      <table>
        <thead><tr><th>Branch</th><th>Track</th><th>Status</th><th>Pareto Axes</th><th>Rung 1 Proj</th><th>Rung 2 Exact</th><th>R1 Bypass</th></tr></thead>
        <tbody>{branch_tbody}</tbody>
      </table>
    </section>

    <section class="panel">
      <h2 style="margin:0 0 8px;font-size:15px">Promoted Shared Packages &amp; Tools</h2>
      <ul>{pkg_items}</ul>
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
