"""Compartmentalized Fundraising & Board KPI Bridge (`fundraising-bridge`).

Runs strictly inside `grp-founders-raise` with access to `company-fundraising` and
read-only aggregate queries against `company-core.metrics_catalog_runs`.
Has ZERO access to `company-support-pii` or raw customer tables (enforced by Cedar forbid).
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
CORE_DB_ID: str = CFG["core_database_id"]
FUNDRAISING_DB_ID: str = CFG["fundraising_database_id"]


def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={"action": action, "input": inp, "options": {"version": 1}},
    )
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp


def db_query(zo: Any, db_id: str, sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    res = zo_call(zo, "zo.database.query", {"database_id": db_id, "sql": sql, "params": params or []})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, row)) for row in first.get("rows", [])]


def db_execute(zo: Any, db_id: str, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": db_id, "statements": statements})


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = str(data["action"])

    if action == "snapshot_approved_kpis":
        runs = db_query(
            zo,
            CORE_DB_ID,
            """
            SELECT run_id, catalog_sha256, as_of_date::text AS as_of_date, metrics_json
            FROM metrics_catalog_runs
            WHERE status = 'fresh'
            ORDER BY created_at DESC LIMIT 1
            """,
        )
        if not runs:
            return {"ok": False, "reason": "no_fresh_metrics_run"}
        latest = runs[0]
        snapshot_id = f"kpi_{uuid.uuid4().hex[:10]}"
        metrics_payload = latest["metrics_json"]
        metrics_str = metrics_payload if isinstance(metrics_payload, str) else json.dumps(metrics_payload)
        db_execute(
            zo,
            FUNDRAISING_DB_ID,
            [
                {
                    "sql": """
                        INSERT INTO kpi_snapshots
                          (snapshot_id, source_run_id, as_of_date, catalog_sha256, metrics_json)
                        VALUES ($1, $2, $3::date, $4, $5::jsonb)
                        ON CONFLICT (source_run_id) DO UPDATE SET
                          metrics_json = excluded.metrics_json,
                          imported_at = now()
                    """,
                    "params": [snapshot_id, latest["run_id"], latest["as_of_date"], latest["catalog_sha256"], metrics_str],
                }
            ],
        )
        saved = db_query(
            zo,
            FUNDRAISING_DB_ID,
            "SELECT snapshot_id, source_run_id, as_of_date::text AS as_of_date, catalog_sha256, metrics_json FROM kpi_snapshots WHERE source_run_id = $1",
            [latest["run_id"]],
        )[0]
        return {"ok": True, "snapshot": saved}

    if action == "upsert_investor":
        inv_id = str(data.get("investor_id") or f"inv_{uuid.uuid4().hex[:10]}")
        db_execute(
            zo,
            FUNDRAISING_DB_ID,
            [
                {
                    "sql": """
                        INSERT INTO investor_pipeline (investor_id, firm_name, stage, access_expires_at, notes, updated_at)
                        VALUES ($1, $2, $3, $4::timestamptz, $5, now())
                        ON CONFLICT (investor_id) DO UPDATE SET
                          firm_name = excluded.firm_name,
                          stage = excluded.stage,
                          access_expires_at = excluded.access_expires_at,
                          notes = excluded.notes,
                          updated_at = now()
                    """,
                    "params": [
                        inv_id,
                        str(data["firm_name"]),
                        str(data.get("stage") or "diligence"),
                        data.get("access_expires_at"),
                        data.get("notes"),
                    ],
                }
            ],
        )
        return {"ok": True, "investor_id": inv_id}

    if action == "stage_qa":
        qa_id = str(data.get("qa_id") or f"qa_{uuid.uuid4().hex[:10]}")
        db_execute(
            zo,
            FUNDRAISING_DB_ID,
            [
                {
                    "sql": """
                        INSERT INTO diligence_qa (qa_id, question, draft_answer, source_snapshot_id, status, updated_at)
                        VALUES ($1, $2, $3, $4, 'draft', now())
                        ON CONFLICT (qa_id) DO UPDATE SET
                          question = excluded.question,
                          draft_answer = excluded.draft_answer,
                          source_snapshot_id = excluded.source_snapshot_id,
                          status = 'draft',
                          updated_at = now()
                    """,
                    "params": [qa_id, str(data["question"]), str(data["draft_answer"]), data.get("source_snapshot_id")],
                }
            ],
        )
        return {"ok": True, "qa_id": qa_id, "status": "draft"}

    if action == "list_state":
        snaps = db_query(zo, FUNDRAISING_DB_ID, "SELECT snapshot_id, as_of_date::text AS as_of_date, metrics_json FROM kpi_snapshots ORDER BY imported_at DESC LIMIT 5")
        invs = db_query(zo, FUNDRAISING_DB_ID, "SELECT investor_id, firm_name, stage, access_expires_at::text AS access_expires_at FROM investor_pipeline ORDER BY updated_at DESC LIMIT 20")
        qas = db_query(zo, FUNDRAISING_DB_ID, "SELECT qa_id, question, status FROM diligence_qa ORDER BY updated_at DESC LIMIT 20")
        return {"ok": True, "snapshots": snaps, "investors": invs, "diligence_qa": qas}

    raise ValueError(f"Unknown action: {action}")
