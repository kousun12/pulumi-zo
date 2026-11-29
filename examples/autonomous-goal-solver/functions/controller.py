"""Zero-LLM deterministic controller & adaptive compute provisioner (`solver-controller`).

Owns all healthy plumbing with zero model tokens:
  - submit_goal: registers a goal in Postgres and requests its first round
  - reconcile_and_dispatch: reclaims expired leases, claims ready slots via
    FOR UPDATE SKIP LOCKED, and auto-pauses the watchdog when the queue drains
  - prepare_round: decides normal vs. fresh_eyes planning and builds the Planner prompt
  - provision_compute: picks micro/standard/heavy_cpu/gpu, checks live GPU headroom
    with graceful CPU fallback, reuses matching VMs or resizes from a shared snapshot,
    and prepares independent Builder and cold Verifier prompts
  - settle_round: grades & records attempt, locks verified wins, updates stagnation,
    stops idle VMs on completion, and emits round_settled to advance the queue
  - get_status: returns concise campaign + per-goal status JSON
"""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
DATABASE_ID: str = CFG["database_id"]
KB_ROOT: str = CFG["kb_root"].rstrip("/")
ROUND_REQUESTED_EVENT_ID: str = CFG["round_requested_event_id"]
ROUND_SETTLED_EVENT_ID: str = CFG["round_settled_event_id"]
MILESTONE_EVENT_ID: str = CFG["milestone_event_id"]
WATCHDOG_SCHEDULE_ID: str = CFG["watchdog_schedule_id"]
SNAPSHOT_IMAGE_ID: str = CFG.get("snapshot_image_id") or ""
MAX_PARALLEL: int = int(CFG.get("max_parallel") or 3)
DEFAULT_MAX_ROUNDS: int = int(CFG.get("default_max_rounds") or 6)
PASS_THRESHOLD: float = float(CFG.get("pass_threshold") or 85.0)
LEASE_TTL_MINUTES: int = int(CFG.get("lease_ttl_minutes") or 45)

PROFILES: dict[str, dict[str, Any]] = {
    "micro": {"vcpus": 1, "memory_mib": 2048, "idle_timeout_seconds": 600},
    "standard": {"vcpus": 4, "memory_mib": 8192, "idle_timeout_seconds": 900},
    "heavy_cpu": {"vcpus": 8, "memory_mib": 16384, "idle_timeout_seconds": 900},
    "gpu": {
        "vcpus": 4,
        "memory_mib": 16384,
        "gpu": {"type": "L4", "count": 1},
        "idle_timeout_seconds": 600,
    },
}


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
    return [dict(zip(cols, r)) for r in first.get("rows", [])]


def db_execute(zo: Any, statements: list[dict[str, Any]]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": statements})


def dispatch_event(zo: Any, event_id: str, data: dict[str, Any], key: str) -> None:
    zo_call(
        zo,
        "zo.event.dispatch",
        {"event_id": event_id, "idempotency_key": key, "data": data},
    )


def parse_json_reply(raw: Any) -> dict[str, Any]:
    text = ""
    if isinstance(raw, dict):
        text = str(raw.get("raw_text") or "")
        if not text and raw:
            return raw
    else:
        text = str(raw or "")
    text = text.strip()
    for candidate in re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S) + [text]:
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return {"raw_summary": text[:600]}


def _stop_machine_safe(zo: Any, machine_id: str | None) -> None:
    if not machine_id:
        return
    try:
        zo_call(zo, "zo.machine.stop", {"machine_id": machine_id})
    except Exception:
        pass


def _provision_adaptive_machine(zo: Any, goal: dict[str, Any], requested_profile: str) -> tuple[str | None, str]:
    profile = requested_profile if requested_profile in PROFILES else "standard"
    if not SNAPSHOT_IMAGE_ID:
        # Knowledge-only mode when no shared machine snapshot is configured yet.
        return goal.get("machine_id"), profile

    if profile == "gpu":
        try:
            quota = zo_call(
                zo,
                "zo.quota.get",
                {"workspace_id": WORKSPACE_ID, "quota_key": "machine.allocated_gpus"},
            )
            headroom = int((quota.get("headroom") or {}).get("amount") or 0)
            if headroom < 1:
                profile = "heavy_cpu"
        except Exception:
            profile = "heavy_cpu"

    existing_id = goal.get("machine_id")
    if existing_id and goal.get("active_profile") == profile:
        return existing_id, profile

    spec = PROFILES[profile]
    resources: dict[str, Any] = {"vcpus": spec["vcpus"], "memory_mib": spec["memory_mib"]}
    body: dict[str, Any] = {
        "workspace_id": WORKSPACE_ID,
        "display_name": f"solver-{goal['goal_id']}-{profile}",
        "description": f"Adaptive compute worker ({profile}) for goal {goal['goal_id']}.",
        "source": {"machine_image_id": SNAPSHOT_IMAGE_ID},
        "resources": resources,
        "lifecycle": {
            "idle_stop_enabled": True,
            "idle_timeout_seconds": spec["idle_timeout_seconds"],
            "auto_wake": True,
        },
        "region": "us",
    }
    if "gpu" in spec:
        resources["gpu"] = spec["gpu"]
        body["init"] = "none"

    try:
        created = zo_call(zo, "zo.machine.create", body)
    except Exception:
        if profile == "gpu":
            return _provision_adaptive_machine(zo, goal, "heavy_cpu")
        raise

    new_id = created["id"]
    new_rev = int(created.get("revision") or 1)
    if existing_id:
        try:
            cur = zo_call(zo, "zo.machine.get", {"machine_id": existing_id})
            zo_call(
                zo,
                "zo.machine.destroy",
                {"machine_id": existing_id, "expected_revision": cur["revision"]},
            )
        except Exception:
            _stop_machine_safe(zo, existing_id)

    db_execute(
        zo,
        [
            {
                "sql": """
                    update goals
                    set machine_id = $2, machine_revision = $3, active_profile = $4,
                        desired_profile = $4, updated_at = now()
                    where goal_id = $1
                """,
                "params": [goal["goal_id"], new_id, new_rev, profile],
            }
        ],
    )
    return new_id, profile


def _reconcile_and_dispatch(zo: Any) -> dict[str, Any]:
    ctrl = db_query(zo, "select state, reason from solver_control where id = 1")
    if ctrl and ctrl[0]["state"] != "active":
        return {"ok": True, "dispatched": [], "skipped_reason": ctrl[0]["state"]}

    # 1. Reclaim expired leases so crashed runs never stall forever.
    db_execute(
        zo,
        [
            {
                "sql": """
                    update goals
                    set status = 'queued', lease_id = null, lease_expires_at = null, updated_at = now()
                    where status = 'running' and lease_expires_at is not null and lease_expires_at < now()
                """,
                "params": [],
            }
        ],
    )

    running = db_query(zo, "select count(*)::int as n from goals where status = 'running'")
    in_flight = int(running[0]["n"]) if running else 0
    slots = max(0, MAX_PARALLEL - in_flight)
    dispatched: list[dict[str, Any]] = []

    for _ in range(slots):
        lease_id = f"lease-{uuid.uuid4().hex[:12]}"
        claimed = db_query(
            zo,
            f"""
            update goals
            set status = 'running',
                round = round + 1,
                lease_id = $1,
                lease_expires_at = now() + interval '{LEASE_TTL_MINUTES} minutes',
                updated_at = now()
            where goal_id = (
              select goal_id from goals
              where status = 'queued' and round < max_rounds
              order by updated_at asc
              limit 1
              for update skip locked
            )
            returning goal_id, round, lease_id
            """,
            [lease_id],
        )
        if not claimed:
            break
        row = claimed[0]
        dispatch_event(
            zo,
            ROUND_REQUESTED_EVENT_ID,
            {"goal_id": row["goal_id"], "round": int(row["round"]), "lease_id": row["lease_id"]},
            key=f"req-{row['goal_id']}-r{row['round']}-{row['lease_id']}",
        )
        dispatched.append(row)

    # Auto-pause watchdog when zero queued or running goals remain.
    remaining = db_query(zo, "select count(*)::int as n from goals where status in ('queued', 'running')")
    if remaining and int(remaining[0]["n"]) == 0:
        try:
            cur = zo_call(zo, "zo.schedule.get", {"schedule_id": WATCHDOG_SCHEDULE_ID})
            if cur.get("lifecycle") == "active":
                zo_call(
                    zo,
                    "zo.schedule.update",
                    {
                        "schedule_id": WATCHDOG_SCHEDULE_ID,
                        "expected_revision": cur["revision"],
                        "lifecycle": "paused",
                    },
                )
        except Exception:
            pass

    return {"ok": True, "dispatched": dispatched, "in_flight": in_flight + len(dispatched)}


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = data["action"]

    if action == "submit_goal":
        goal_id = str(data["goal_id"])
        title = str(data.get("title") or goal_id)
        brief_path = str(data.get("brief_path") or f"{KB_ROOT}/Goals/{goal_id}/brief.md")
        mode = str(data.get("mode") or "iterative")
        max_rounds = int(data.get("max_rounds") or DEFAULT_MAX_ROUNDS)
        desired_profile = data.get("desired_profile")

        db_execute(
            zo,
            [
                {
                    "sql": """
                        insert into goals (goal_id, title, brief_path, mode, status, max_rounds, desired_profile, updated_at)
                        values ($1, $2, $3, $4, 'queued', $5, $6, now())
                        on conflict (goal_id) do update
                        set title = excluded.title,
                            brief_path = excluded.brief_path,
                            mode = excluded.mode,
                            max_rounds = excluded.max_rounds,
                            desired_profile = coalesce(excluded.desired_profile, goals.desired_profile),
                            status = 'queued',
                            updated_at = now()
                    """,
                    "params": [goal_id, title, brief_path, mode, max_rounds, desired_profile],
                }
            ],
        )
        res = _reconcile_and_dispatch(zo)
        return {"ok": True, "goal_id": goal_id, "dispatch": res}

    if action == "reconcile_and_dispatch":
        return _reconcile_and_dispatch(zo)

    if action == "prepare_round":
        goal_id = str(data["goal_id"])
        round_num = int(data.get("round") or 1)
        rows = db_query(zo, "select * from goals where goal_id = $1", [goal_id])
        if not rows:
            raise ValueError(f"Unknown goal_id: {goal_id}")
        goal = rows[0]
        locks = db_query(zo, "select rule, source from locked_decisions where goal_id = $1 order by id", [goal_id])
        prior = db_query(
            zo,
            "select round, score, passed, verdict_json, debrief from attempts where goal_id = $1 order by round desc limit 3",
            [goal_id],
        )
        stagnation = int(goal.get("stagnation_count") or 0)
        fresh_eyes = round_num > 1 and stagnation >= 2
        needs_plan = round_num == 1 or fresh_eyes
        attempt_id = f"{goal_id}-r{round_num}-{uuid.uuid4().hex[:6]}"
        artifacts_path = f"{KB_ROOT}/Goals/{goal_id}/attempts/r{round_num}"

        locks_text = "\n".join(f"- [{l['source']}] {l['rule']}" for l in locks) or "(none yet)"
        prior_text = json.dumps(prior, default=str)[:3000] if not fresh_eyes else "(omitted intentionally for fresh_eyes reframing)"
        plan_prompt = (
            f"Goal `{goal_id}` ({goal['title']}) — Round {round_num} ({'fresh_eyes' if fresh_eyes else 'initial'} planning).\n"
            f"Read `{goal['brief_path']}` and `{KB_ROOT}/System/PLAYBOOK.md`.\n"
            f"Mode: `{goal['mode']}`.\n"
            f"Locked decisions you MUST preserve:\n{locks_text}\n"
            f"Recent history: {prior_text}\n"
            f"Triage hint: {goal.get('triage_hint') or 'none'}\n\n"
            "Return strict JSON: "
            '{"compute_profile":"micro|standard|heavy_cpu|gpu","strategy":"...","subtasks":[...],"verification_checklist":[...]}.'
        )
        return {
            "ok": True,
            "goal_id": goal_id,
            "attempt_id": attempt_id,
            "round": round_num,
            "mode": "fresh_eyes" if fresh_eyes else "normal",
            "needs_plan": needs_plan,
            "artifacts_path": artifacts_path,
            "plan_prompt": plan_prompt,
        }

    if action == "provision_compute":
        goal_id = str(data["goal_id"])
        round_num = int(data.get("round") or 1)
        artifacts_path = str(data.get("artifacts_path") or f"{KB_ROOT}/Goals/{goal_id}/attempts/r{round_num}")
        rows = db_query(zo, "select * from goals where goal_id = $1", [goal_id])
        if not rows:
            raise ValueError(f"Unknown goal_id: {goal_id}")
        goal = rows[0]
        plan = parse_json_reply(data.get("plan_reply"))
        requested = str(plan.get("compute_profile") or goal.get("desired_profile") or "standard")
        machine_id, active_profile = _provision_adaptive_machine(zo, goal, requested)

        locks = db_query(zo, "select rule from locked_decisions where goal_id = $1 order by id", [goal_id])
        locks_text = "\n".join(f"- {l['rule']}" for l in locks) or "(none yet)"
        last_attempts = db_query(
            zo,
            "select round, score, verdict_json from attempts where goal_id = $1 order by round desc limit 1",
            [goal_id],
        )
        last_verdict = json.dumps(last_attempts[0]["verdict_json"], default=str)[:2000] if last_attempts else "(first round)"

        build_prompt = (
            f"Solve goal `{goal_id}` ({goal['title']}) — Round {round_num}.\n"
            f"Brief: `{goal['brief_path']}`\n"
            f"Output folder: `{artifacts_path}`\n"
            f"Assigned machine: `{machine_id or 'knowledge-only'}` (profile: `{active_profile}`)\n"
            f"Locked decisions (do NOT regress):\n{locks_text}\n"
            f"Planner guidance: {json.dumps(plan, default=str)[:2500]}\n"
            f"Previous verifier feedback: {last_verdict}\n"
            f"Triage hint: {goal.get('triage_hint') or 'none'}\n\n"
            "Write all deliverables and verification proxies to the output folder. "
            "Respond with strict JSON: {\"artifacts\": [...], \"debrief\": \"...\"}."
        )
        # Built deterministically from brief + locks + output path — zero Builder history leaks!
        verify_prompt = (
            f"Cold independent verification for goal `{goal_id}` ({goal['title']}) — Round {round_num}.\n"
            f"Read `{goal['brief_path']}` and inspect every file under `{artifacts_path}`.\n"
            f"Locked decisions that MUST still hold:\n{locks_text}\n\n"
            f"Score 0-100 (pass requires score >= {PASS_THRESHOLD} and zero blocking defects). "
            "Return strict JSON: "
            '{"passed": true|false, "score": 0, "locked_wins": [...], "blocking_defects": [...], "summary": "..."}.'
        )
        return {
            "ok": True,
            "goal_id": goal_id,
            "machine_id": machine_id,
            "compute_profile": active_profile,
            "build_prompt": build_prompt,
            "verify_prompt": verify_prompt,
        }

    if action == "settle_round":
        goal_id = str(data["goal_id"])
        attempt_id = str(data.get("attempt_id") or f"{goal_id}-r{data.get('round') or 1}")
        round_num = int(data.get("round") or 1)
        mode = str(data.get("mode") or "normal")
        compute_profile = str(data.get("compute_profile") or "standard")
        artifacts_path = str(data.get("artifacts_path") or f"{KB_ROOT}/Goals/{goal_id}/attempts/r{round_num}")

        rows = db_query(zo, "select * from goals where goal_id = $1", [goal_id])
        if not rows:
            raise ValueError(f"Unknown goal_id: {goal_id}")
        goal = rows[0]

        builder_obj = parse_json_reply(data.get("builder_reply"))
        verdict = parse_json_reply(data.get("verdict_reply"))
        score = float(verdict.get("score") or 0.0)
        passed = bool(verdict.get("passed")) and score >= PASS_THRESHOLD
        debrief = str(builder_obj.get("debrief") or verdict.get("summary") or "")[:1500]

        prev_best = float(goal.get("best_score") or 0.0)
        improved = score > prev_best + 0.5
        stagnation = 0 if (passed or improved) else int(goal.get("stagnation_count") or 0) + 1
        max_rounds = int(goal.get("max_rounds") or DEFAULT_MAX_ROUNDS)

        if passed:
            new_status = "passed"
        elif round_num >= max_rounds:
            new_status = "needs_human"
        else:
            new_status = "queued"

        stmts: list[dict[str, Any]] = [
            {
                "sql": """
                    insert into attempts (
                      attempt_id, goal_id, round, mode, compute_profile, artifacts_path,
                      score, passed, verdict_json, debrief,
                      planner_session_id, builder_session_id, verifier_session_id
                    ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)
                    on conflict (attempt_id) do update
                    set score = excluded.score, passed = excluded.passed, verdict_json = excluded.verdict_json
                """,
                "params": [
                    attempt_id,
                    goal_id,
                    round_num,
                    mode,
                    compute_profile,
                    artifacts_path,
                    score,
                    passed,
                    json.dumps(verdict),
                    debrief,
                    data.get("planner_session_id"),
                    data.get("builder_session_id"),
                    data.get("verifier_session_id"),
                ],
            },
            {
                "sql": """
                    update goals
                    set status = $2,
                        stagnation_count = $3,
                        best_score = greatest(best_score, $4),
                        best_attempt_id = case when $4 >= best_score then $5 else best_attempt_id end,
                        lease_id = null,
                        lease_expires_at = null,
                        triage_hint = null,
                        updated_at = now()
                    where goal_id = $1
                """,
                "params": [goal_id, new_status, stagnation, score, attempt_id],
            },
        ]

        for win in verdict.get("locked_wins") or []:
            rule = str(win).strip()
            if rule:
                stmts.append(
                    {
                        "sql": """
                            insert into locked_decisions (goal_id, rule, source)
                            values ($1, $2, 'verified_round')
                            on conflict (goal_id, rule) do nothing
                        """,
                        "params": [goal_id, rule[:400]],
                    }
                )

        if debrief:
            stmts.append(
                {
                    "sql": "insert into learnings (goal_id, category, lesson) values ($1, $2, $3)",
                    "params": [goal_id, "round_debrief", debrief[:500]],
                }
            )

        db_execute(zo, stmts)

        if new_status in ("passed", "needs_human"):
            _stop_machine_safe(zo, goal.get("machine_id"))
            dispatch_event(
                zo,
                MILESTONE_EVENT_ID,
                {
                    "goal_id": goal_id,
                    "milestone": new_status,
                    "round": round_num,
                    "score": score,
                    "summary": str(verdict.get("summary") or f"Goal {goal_id} finished with status {new_status}."),
                },
                key=f"mile-{goal_id}-r{round_num}-{new_status}",
            )

        dispatch_event(
            zo,
            ROUND_SETTLED_EVENT_ID,
            {"goal_id": goal_id, "round": round_num, "status": new_status, "score": score},
            key=f"settle-{goal_id}-r{round_num}",
        )
        return {"ok": True, "goal_id": goal_id, "status": new_status, "score": score, "passed": passed}

    if action == "get_status":
        ctrl = db_query(zo, "select state, reason, updated_at from solver_control where id = 1")
        goals = db_query(
            zo,
            "select goal_id, title, mode, status, round, max_rounds, stagnation_count, active_profile, best_score, updated_at from goals order by updated_at desc",
        )
        return {"ok": True, "control": ctrl[0] if ctrl else {}, "goals": goals}

    raise ValueError(f"Unknown action: {action}")
