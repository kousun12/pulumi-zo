"""Privileged Hop-2 Merger & Serialized Release Line (`release-merger`).

Cedar `forbid` walled strictly to `grp-release-maintainers` and workspace owners.
Untrusted coding and test runs NEVER execute under this principal; it verifies the
Hop-1 receipt recorded by `company-core-ops`, acquires the singleton `release_lock`,
and closes a code step to `done` ONLY after its after-deploy watch returns `clean`.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
CORE_DB_ID: str = CFG["core_database_id"]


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


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = str(data["action"])

    if action == "merge_and_start_release":
        step_id = str(data["step_id"])
        expected_receipt = str(data["verify_receipt"])
        lock = db_query(zo, "SELECT * FROM release_lock WHERE id = 1")[0]
        if lock.get("pipeline_paused"):
            return {"ok": False, "reason": "release_line_halted", "halt_reason": lock.get("halt_reason")}
        if lock.get("active_release_id"):
            return {"ok": False, "reason": "release_in_flight", "active_release_id": lock.get("active_release_id")}

        rows = db_query(
            zo,
            """
            SELECT st.step_id, st.spec_id, st.status, st.head_sha, st.verify_receipt,
                   st.spec_hash_at_claim, sp.locked_sections_sha256
            FROM change_steps st JOIN change_specs sp ON sp.spec_id = st.spec_id
            WHERE st.step_id = $1
            """,
            [step_id],
        )
        if not rows:
            return {"ok": False, "reason": "step_not_found"}
        st = rows[0]
        if st["status"] != "merge_ready":
            return {"ok": False, "reason": f"invalid_step_status:{st['status']}"}
        if st["verify_receipt"] != expected_receipt:
            return {"ok": False, "reason": "receipt_mismatch"}
        if st["spec_hash_at_claim"] != st["locked_sections_sha256"]:
            return {"ok": False, "reason": "spec_changed_before_merge"}

        cfg_row = (db_query(zo, "SELECT after_deploy_minutes FROM pace_config WHERE id = 1") or [{"after_deploy_minutes": 15}])[0]
        watch_mins = int(cfg_row["after_deploy_minutes"])
        now = datetime.now(timezone.utc)
        release_id = f"rel_{uuid.uuid4().hex[:12]}"
        commit_sha = str(st["head_sha"])
        pred_sha = lock.get("last_deployed_sha")

        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO releases
                          (release_id, step_id, commit_sha, predecessor_sha, status, watch_started_at, watch_ends_at)
                        VALUES ($1, $2, $3, $4, 'watching', $5::timestamptz, $6::timestamptz)
                    """,
                    "params": [
                        release_id,
                        step_id,
                        commit_sha,
                        pred_sha,
                        now.isoformat(),
                        (now + timedelta(minutes=watch_mins)).isoformat(),
                    ],
                },
                {
                    "sql": "UPDATE release_lock SET active_release_id = $1, updated_at = now() WHERE id = 1",
                    "params": [release_id],
                },
                {
                    "sql": "UPDATE change_steps SET status = 'watching', updated_at = now() WHERE step_id = $1",
                    "params": [step_id],
                },
                {
                    "sql": "UPDATE change_specs SET status = 'in_progress', updated_at = now() WHERE spec_id = $1",
                    "params": [st["spec_id"]],
                },
            ],
        )
        return {
            "ok": True,
            "release_id": release_id,
            "commit_sha": commit_sha,
            "predecessor_sha": pred_sha,
            "status": "watching",
            "watch_minutes": watch_mins,
        }

    if action == "finish_watch":
        release_id = str(data["release_id"])
        verdict = str(data["verdict"])
        if verdict not in ("clean", "breached"):
            raise ValueError("verdict must be 'clean' or 'breached'")
        rows = db_query(zo, "SELECT * FROM releases WHERE release_id = $1", [release_id])
        if not rows:
            return {"ok": False, "reason": "release_not_found"}
        rel = rows[0]

        if verdict == "clean":
            db_execute(
                zo,
                [
                    {
                        "sql": "UPDATE releases SET status = 'succeeded', watch_verdict = 'clean', finished_at = now() WHERE release_id = $1",
                        "params": [release_id],
                    },
                    {
                        "sql": "UPDATE release_lock SET active_release_id = NULL, last_deployed_sha = $1, updated_at = now() WHERE id = 1",
                        "params": [rel["commit_sha"]],
                    },
                    {
                        "sql": "UPDATE change_steps SET status = 'done', updated_at = now() WHERE step_id = $1",
                        "params": [rel["step_id"]],
                    },
                    {
                        "sql": """
                            UPDATE change_specs SET status = 'done', updated_at = now()
                            WHERE spec_id = (SELECT spec_id FROM change_steps WHERE step_id = $1)
                        """,
                        "params": [rel["step_id"]],
                    },
                ],
            )
            return {"ok": True, "release_id": release_id, "status": "succeeded", "step_status": "done"}

        reason = str(data.get("reason") or "after_deploy_watch_breached")
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE releases SET status = 'halted', watch_verdict = 'breached', finished_at = now() WHERE release_id = $1",
                    "params": [release_id],
                },
                {
                    "sql": """
                        UPDATE release_lock
                        SET active_release_id = NULL, pipeline_paused = true, halt_reason = $1,
                            halted_at = now(), halted_by = 'after-deploy-watch', updated_at = now()
                        WHERE id = 1
                    """,
                    "params": [reason],
                },
                {
                    "sql": "UPDATE change_steps SET status = 'escalated', last_error = $2, updated_at = now() WHERE step_id = $1",
                    "params": [rel["step_id"], reason],
                },
            ],
        )
        return {"ok": True, "release_id": release_id, "status": "halted", "halt_reason": reason}

    if action == "halt_line":
        reason = str(data.get("reason") or "manual_halt")
        actor = str(data.get("actor") or "operator")
        db_execute(
            zo,
            [
                {
                    "sql": """
                        UPDATE release_lock
                        SET pipeline_paused = true, halt_reason = $1, halted_at = now(),
                            halted_by = $2, active_release_id = NULL, updated_at = now()
                        WHERE id = 1
                    """,
                    "params": [reason, actor],
                }
            ],
        )
        return {"ok": True, "pipeline_paused": True, "halt_reason": reason}

    if action == "clear_halt":
        db_execute(
            zo,
            [
                {
                    "sql": """
                        UPDATE release_lock
                        SET pipeline_paused = false, halt_reason = NULL, halted_at = NULL,
                            halted_by = NULL, updated_at = now()
                        WHERE id = 1
                    """,
                    "params": [],
                }
            ],
        )
        return {"ok": True, "pipeline_paused": False}

    raise ValueError(f"Unknown action: {action}")
