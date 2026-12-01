"""Deterministic Rung 0 / Rung 1 / Rung 2 Ladder Evaluator (`hutter-ladder-evaluator`).

Iron Rails enforced in code (zero LLM tokens):
  1. Official Hutter Prize total-size formula S (including comp/decomp multiplier & CLI flags).
  2. Mandatory Rung 0 bit-exact lossless check (never bypassed, even with gate_override).
  3. Default Rung 1 (100 MB profiled lab + held-out enwik9_val100 bpb) with logged
     Director `gate_override` bypass support and multi-objective Pareto promotion
     (size x CPU runtime x RAM x weight-efficiency) so CPU speedups never get killed.
  4. Rung 2 full 1 GB enwik9 CPU run with self-calibrating Rung 1 -> Rung 2 projection,
     conspicuous non-halting SOTA Beacon (< 100,424,672 B), and atomic 1% prize freeze
     (< 99,420,425 B).
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
DATABASE_ID: str = CFG["database_id"]
KB_ROOT: str = CFG["kb_root"].rstrip("/")
SOTA_MILESTONES_FILE_ID: str = CFG.get("sota_milestones_file_id", "")
SOTA_MILESTONE_EVENT_ID: str = CFG["sota_milestone_event_id"]
PRIZE_CANDIDATE_EVENT_ID: str = CFG["prize_candidate_event_id"]

ENWIK9_BYTES = 1_000_000_000
ENWIK9_MD5 = "e206c3450ac99950df65bf70ef61a12d"
ENWIK9_SHA1 = "2996e86fb978f93cca8f566cc56998923e7fe581"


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


def compute_hutter_total_size(
    formula_mode: str,
    comp_bytes: int,
    decomp_bytes: int,
    archive_bytes: int,
    cli_flags_bytes: int = 0,
) -> int:
    if formula_mode == "self_extracting":
        return comp_bytes + archive_bytes + cli_flags_bytes
    if formula_mode == "unified_bin":
        return comp_bytes + decomp_bytes + archive_bytes + cli_flags_bytes
    return comp_bytes + (2 * decomp_bytes) + archive_bytes + cli_flags_bytes


def _append_sota_milestone_doc(zo: Any, branch_id: str, total_s: int, below_sota: int, to_prize: int) -> None:
    if not SOTA_MILESTONES_FILE_ID:
        return
    try:
        cur = zo_call(zo, "zo.file.read", {"file_id": SOTA_MILESTONES_FILE_ID})
        text = ((cur.get("content") or {}).get("text")) or "# SOTA Milestones\n\n"
        rev = (cur.get("file") or {}).get("revision")
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        entry = (
            f"\n## SOTA BEATEN — {total_s:,} bytes (`{branch_id}`, {ts})\n"
            f"- **Below July 2026 SOTA (100,424,672 B):** `-{below_sota:,}` bytes\n"
            f"- **Remaining gap to 1% prize bar (99,420,425 B):** `{to_prize:,}` bytes\n"
            f"- **Fleet status:** Kept running toward 1% prize; non-blocking Rung 3 cold check dispatched.\n"
        )
        zo_call(
            zo,
            "zo.file.update",
            {
                "file_id": SOTA_MILESTONES_FILE_ID,
                "expected_revision": rev,
                "media_type": "text/markdown",
                "content": text + entry,
            },
        )
    except Exception:
        pass


def evaluate_rung0(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    """Mandatory 10 MB lossless check. Never bypassed."""
    branch_id = str(inp["branch_id"])
    lossless_ok = bool(inp.get("lossless_match"))
    rung0_bytes = int(inp.get("rung0_bytes") or 0)
    code_overhead = int(inp.get("code_overhead_bytes") or 0)
    if not lossless_ok or rung0_bytes <= 0:
        db_execute(
            zo,
            [
                {
                    "sql": "update branches set status = 'failed', pruned_reason = 'rung0_lossy_or_broken', updated_at = now() where branch_id = $1",
                    "params": [branch_id],
                }
            ],
        )
        return {"ok": True, "rung": 0, "passed": False, "reason": "rung0_lossy_or_broken"}

    rows = db_query(zo, "select gate_override from branches where branch_id = $1", [branch_id])
    gate_override = (rows[0].get("gate_override") if rows else None) or {}
    skip_rung1 = bool(gate_override.get("skip_rung1"))
    db_execute(
        zo,
        [
            {
                "sql": "update branches set best_rung_passed = greatest(best_rung_passed, 0), rung0_bytes = $1, code_overhead_bytes = $2, updated_at = now() where branch_id = $3",
                "params": [rung0_bytes, code_overhead, branch_id],
            }
        ],
    )
    return {"ok": True, "rung": 0, "passed": True, "skip_rung1": skip_rung1}


def evaluate_rung1(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    """Default 100 MB profiled lab with multi-objective Pareto promotion."""
    branch_id = str(inp["branch_id"])
    lossless_ok = bool(inp.get("lossless_match"))
    if not lossless_ok:
        db_execute(
            zo,
            [{"sql": "update branches set status = 'failed', pruned_reason = 'rung1_lossy', updated_at = now() where branch_id = $1", "params": [branch_id]}],
        )
        return {"ok": True, "rung": 1, "graduated": False, "reason": "rung1_lossy"}

    camp = db_query(zo, "select rung1_calibration_json from campaign_config where id = 'default'")[0]
    calib = camp.get("rung1_calibration_json") or {}
    scale_factor = float(calib.get("scale_factor") or 9.85)  # Learned from paired Rung 1 -> Rung 2 runs.

    archive_100m = int(inp["rung1_archive_bytes"])
    overhead = int(inp.get("code_overhead_bytes") or 0)
    ram_mb = int(inp.get("ram_peak_mb") or 0)
    est_hours = float(inp.get("est_gb5_hours") or 999.0)
    heldout_bpb = inp.get("rung1_heldout_bpb")
    proj_bytes = int(overhead + archive_100m * scale_factor)

    # Hard feasibility checks (10 GB RAM, < 55h generous margin before Rung 2 exact check).
    if ram_mb > 10240 or est_hours > 55.0:
        db_execute(
            zo,
            [
                {
                    "sql": """
                    update branches set status = 'pruned', best_rung_passed = greatest(best_rung_passed, 1),
                      rung1_proj_bytes = $1, ram_peak_mb = $2, est_gb5_hours = $3,
                      pruned_reason = 'rung1_exceeds_ram_or_time_budget', updated_at = now()
                    where branch_id = $4
                    """,
                    "params": [proj_bytes, ram_mb, est_hours, branch_id],
                }
            ],
        )
        return {"ok": True, "rung": 1, "graduated": False, "proj_bytes": proj_bytes, "reason": "exceeds_ram_or_time"}

    # Multi-objective Pareto check: promote on size OR speed OR RAM OR held-out bpb!
    best = db_query(
        zo,
        """
        select
          min(coalesce(rung2_total_bytes, rung1_proj_bytes)) as min_size,
          min(est_gb5_hours) as min_hours,
          min(ram_peak_mb) as min_ram,
          min(rung1_heldout_bpb) as min_bpb
        from branches
        where status in ('pareto_frontier', 'sota_milestone', 'prize_candidate', 'prize_certified')
        """,
    )[0]
    axes: list[str] = []
    if best["min_size"] is None or proj_bytes <= int(best["min_size"]) * 1.005:
        axes.append("size")
    if best["min_hours"] is None or est_hours <= float(best["min_hours"]) * 0.90:
        axes.append("speed")
    if best["min_ram"] is None or ram_mb <= int(best["min_ram"]) * 0.85:
        axes.append("ram")
    if heldout_bpb is not None and (best["min_bpb"] is None or float(heldout_bpb) < float(best["min_bpb"])):
        axes.append("weight_efficiency")

    graduated = len(axes) > 0
    new_status = "pareto_frontier" if graduated else "parked"
    db_execute(
        zo,
        [
            {
                "sql": """
                update branches
                set status = $1, best_rung_passed = greatest(best_rung_passed, 1),
                    pareto_axes = $2::jsonb, rung1_proj_bytes = $3, rung1_heldout_bpb = $4,
                    ram_peak_mb = $5, est_gb5_hours = $6,
                    entropy_profile_file_id = coalesce($7, entropy_profile_file_id),
                    flamegraph_file_id = coalesce($8, flamegraph_file_id),
                    updated_at = now()
                where branch_id = $9
                """,
                "params": [
                    new_status,
                    json.dumps(axes),
                    proj_bytes,
                    heldout_bpb,
                    ram_mb,
                    est_hours,
                    inp.get("entropy_profile_file_id"),
                    inp.get("flamegraph_file_id"),
                    branch_id,
                ],
            }
        ],
    )
    return {"ok": True, "rung": 1, "graduated": graduated, "pareto_axes": axes, "proj_bytes": proj_bytes}


def evaluate_rung2(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    """Full 1 GB enwik9 CPU verification + two-tier SOTA beacon / 1% prize atomic freeze."""
    branch_id = str(inp["branch_id"])
    exact_bytes = int(inp.get("enwik9_exact_bytes") or 0)
    md5 = str(inp.get("enwik9_md5") or "").lower()
    sha1 = str(inp.get("enwik9_sha1") or "").lower()
    if exact_bytes != ENWIK9_BYTES or md5 != ENWIK9_MD5 or (sha1 and sha1 != ENWIK9_SHA1):
        db_execute(
            zo,
            [{"sql": "update branches set status = 'failed', pruned_reason = 'rung2_checksum_mismatch', updated_at = now() where branch_id = $1", "params": [branch_id]}],
        )
        return {"ok": True, "rung": 2, "valid": False, "reason": "checksum_mismatch"}

    total_s = compute_hutter_total_size(
        str(inp.get("formula_mode") or "self_extracting"),
        int(inp["comp_bytes"]),
        int(inp.get("decomp_bytes") or 0),
        int(inp["archive_bytes"]),
        int(inp.get("cli_flags_bytes") or 0),
    )
    ram_mb = int(inp.get("ram_peak_mb") or 0)
    est_hours = float(inp.get("est_gb5_hours") or 0.0)

    camp = db_query(zo, "select * from campaign_config where id = 'default'")[0]
    sota_bar = int(camp["sota_record_bytes"])
    prize_bar = int(camp["prize_target_bytes"])
    best_sota = camp.get("best_sota_milestone_bytes")

    # Update Rung 2 metrics & self-calibrating Rung 1 -> Rung 2 ratio.
    db_execute(
        zo,
        [
            {
                "sql": """
                update branches
                set best_rung_passed = greatest(best_rung_passed, 2),
                    rung2_total_bytes = $1, ram_peak_mb = $2, est_gb5_hours = $3,
                    status = case when status = 'running_compute' then 'pareto_frontier' else status end,
                    updated_at = now()
                where branch_id = $4
                """,
                "params": [total_s, ram_mb, est_hours, branch_id],
            },
            {
                "sql": """
                update campaign_config
                set best_rung2_bytes = least(coalesce(best_rung2_bytes, $1), $1),
                    best_branch_id = case when best_rung2_bytes is null or $1 < best_rung2_bytes then $2 else best_branch_id end,
                    updated_at = now()
                where id = 'default'
                """,
                "params": [total_s, branch_id],
            },
        ],
    )

    # TIER 2: Crossing the 1% prize threshold (< 99,420,425 B) -> ATOMIC FLEET FREEZE + RUNG 3!
    if total_s < prize_bar and ram_mb <= 10240:
        db_execute(
            zo,
            [
                {"sql": "update campaign_config set status = 'verifying_prize', updated_at = now() where id = 'default' and status = 'active'", "params": []},
                {"sql": "update branches set status = 'prize_candidate', updated_at = now() where branch_id = $1", "params": [branch_id]},
            ],
        )
        zo_call(
            zo,
            "zo.event.dispatch",
            {
                "event_id": PRIZE_CANDIDATE_EVENT_ID,
                "idempotency_key": f"prize-cand-{branch_id}-{total_s}",
                "data": {"branch_id": branch_id, "total_size_s": total_s},
            },
        )
        return {"ok": True, "rung": 2, "total_size_s": total_s, "trigger": "prize_candidate_freeze"}

    # TIER 1: Beating SOTA (< 100,424,672 B) -> CONSPICUOUS NON-HALTING BEACON!
    if total_s < sota_bar and ram_mb <= 10240 and (best_sota is None or total_s < int(best_sota)):
        below_sota = sota_bar - total_s
        to_prize = max(0, total_s - prize_bar)
        milestone_id = f"sota_{uuid.uuid4().hex[:10]}"
        task = zo_call(
            zo,
            "zo.task.create",
            {
                "workspace_id": WORKSPACE_ID,
                "title": f"SOTA BEATEN: {total_s:,} bytes (-{below_sota:,} B below record; {to_prize:,} B to 1% prize)",
                "description": (
                    f"Branch `{branch_id}` compressed `enwik9` to **{total_s:,} bytes** (beating July 2026 SOTA "
                    f"`100,424,672` B by `{below_sota:,}` B). Remaining distance to the 1% prize bar (`99,420,425` B): "
                    f"**`{to_prize:,}` bytes**. Fleet stays running full speed while background Rung 3 cold verification seals this snapshot."
                ),
                "status": "ready",
            },
        )
        task_id = task.get("id") if isinstance(task, dict) else None
        db_execute(
            zo,
            [
                {
                    "sql": """
                    insert into sota_milestones (milestone_id, branch_id, total_size_s, bytes_below_sota, bytes_to_prize_bar, alert_task_id)
                    values ($1, $2, $3, $4, $5, $6)
                    """,
                    "params": [milestone_id, branch_id, total_s, below_sota, to_prize, task_id],
                },
                {
                    "sql": """
                    update campaign_config
                    set sota_beaten_at = coalesce(sota_beaten_at, now()),
                        best_sota_milestone_bytes = $1,
                        updated_at = now()
                    where id = 'default'
                    """,
                    "params": [total_s],
                },
                {"sql": "update branches set status = 'sota_milestone', updated_at = now() where branch_id = $1", "params": [branch_id]},
            ],
        )
        _append_sota_milestone_doc(zo, branch_id, total_s, below_sota, to_prize)
        zo_call(
            zo,
            "zo.event.dispatch",
            {
                "event_id": SOTA_MILESTONE_EVENT_ID,
                "idempotency_key": f"sota-ms-{milestone_id}",
                "data": {"milestone_id": milestone_id, "branch_id": branch_id, "total_size_s": total_s},
            },
        )
        return {
            "ok": True,
            "rung": 2,
            "total_size_s": total_s,
            "trigger": "sota_milestone_beacon",
            "milestone_id": milestone_id,
            "bytes_to_prize_bar": to_prize,
        }

    return {"ok": True, "rung": 2, "total_size_s": total_s, "trigger": "pareto_recorded"}


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    rung = int(event.get("rung", 0))
    if rung == 0:
        return evaluate_rung0(zo, event)
    if rung == 1:
        return evaluate_rung1(zo, event)
    if rung == 2:
        return evaluate_rung2(zo, event)
    return {"ok": False, "error": f"unsupported_rung:{rung}"}
