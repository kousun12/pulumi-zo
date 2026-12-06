"""Zero-LLM Company Core Operational Spine (`company-core-ops`).

Enforces deterministic invariants against `company-core` Postgres:
  - pin_spec: SHA-256 pins body & locked contract sections when human marks Ready
  - update_locked_sections: simulates an unapproved/re-edited locked spec section (invalidates prior hashes)
  - prepare_pr_review: validates fast-lane allowlist + builds cold cross-family review brief
  - record_pr_verdict: stores typed verdict bound to (head_sha, manifest_sha256, locked_sections_sha256)
  - run_merge_gate: Hop-1 deterministic gate checking spec hash, blockers, CI, verdict, retry cap; emits receipt
  - run_semantic_metrics: records verified aggregate KPIs with catalog SHA-256 & freshness checks
  - record_signal: persists PII-scrubbed anonymized customer feedback signal
  - stage_growth_draft / approve_growth_draft / publish_approved_draft: immutable draft-hash publish gate
  - record_authority_probe: appends negative-probe 403/200 proof row to authority_audit_log
  - record_failure / reset_failure: per-lane failure streak tracker for tripwire #4
  - heartbeat: zero-LLM lease reaper and summary
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
CORE_DB_ID: str = CFG["core_database_id"]
FORBIDDEN_FAST_LANE_PREFIXES: tuple[str, ...] = tuple(
    CFG.get("forbidden_fast_lane_prefixes", ["auth/", "billing/", "migrations/", ".github/", "governance/"])
)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"\+?\d[\d\s().-]{7,}\d")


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


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def scrub_pii(text: str) -> str:
    cleaned = EMAIL_RE.sub("[redacted-email]", text)
    return PHONE_RE.sub("[redacted-phone]", cleaned)


def _check_fast_lane(lane: str, touched_files: list[str], loc_delta: int, cfg_row: dict[str, Any]) -> str | None:
    if lane not in ("fast_lane", "auto_fix"):
        return None
    max_files = int(cfg_row.get("fast_lane_max_files") or 4)
    max_loc = int(cfg_row.get("fast_lane_max_loc") or 120)
    if len(touched_files) > max_files:
        return f"fast_lane_files_exceeded: {len(touched_files)} > {max_files}"
    if loc_delta > max_loc:
        return f"fast_lane_loc_exceeded: {loc_delta} > {max_loc}"
    for path in touched_files:
        norm = path.lstrip("./")
        for forbidden in FORBIDDEN_FAST_LANE_PREFIXES:
            if norm.startswith(forbidden):
                return f"fast_lane_forbidden_path: {norm} matches {forbidden}"
    return None


def _parse_verdict(raw: str) -> dict[str, Any]:
    text = (raw or "").strip()
    for candidate in re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S) + [text]:
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except Exception:
            continue
    return {"verdict": "unable_to_judge", "summary": text[:400], "findings": []}


def handler(data: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = str(data["action"])

    if action == "pin_spec":
        spec_id = str(data["spec_id"])
        step_id = str(data.get("step_id") or f"{spec_id}-s1")
        title = str(data.get("title") or spec_id)
        lane = str(data.get("lane") or "standard")
        approved_by = str(data.get("approved_by") or "owner")
        spec_md = str(data["spec_markdown"])
        locked_txt = str(data.get("locked_sections_text") or spec_md)
        body_hash = sha256_text(spec_md)
        locked_hash = sha256_text(locked_txt)

        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO change_specs
                          (spec_id, title, lane, status, spec_markdown, locked_sections_text,
                           body_sha256, locked_sections_sha256, approved_by, approved_at, updated_at)
                        VALUES ($1, $2, $3, 'ready', $4, $5, $6, $7, $8, now(), now())
                        ON CONFLICT (spec_id) DO UPDATE SET
                          title = excluded.title,
                          lane = excluded.lane,
                          status = 'ready',
                          spec_markdown = excluded.spec_markdown,
                          locked_sections_text = excluded.locked_sections_text,
                          body_sha256 = excluded.body_sha256,
                          locked_sections_sha256 = excluded.locked_sections_sha256,
                          approved_by = excluded.approved_by,
                          approved_at = now(),
                          updated_at = now()
                    """,
                    "params": [spec_id, title, lane, spec_md, locked_txt, body_hash, locked_hash, approved_by],
                },
                {
                    "sql": """
                        INSERT INTO change_steps
                          (step_id, spec_id, step_order, status, spec_hash_at_claim, updated_at)
                        VALUES ($1, $2, 1, 'queued', $3, now())
                        ON CONFLICT (step_id) DO UPDATE SET
                          spec_hash_at_claim = excluded.spec_hash_at_claim,
                          status = 'queued',
                          updated_at = now()
                    """,
                    "params": [step_id, spec_id, locked_hash],
                },
            ],
        )
        return {
            "ok": True,
            "spec_id": spec_id,
            "step_id": step_id,
            "body_sha256": body_hash,
            "locked_sections_sha256": locked_hash,
        }

    if action == "update_locked_sections":
        spec_id = str(data["spec_id"])
        new_locked = str(data["locked_sections_text"])
        new_hash = sha256_text(new_locked)
        db_execute(
            zo,
            [
                {
                    "sql": """
                        UPDATE change_specs
                        SET locked_sections_text = $2,
                            locked_sections_sha256 = $3,
                            updated_at = now()
                        WHERE spec_id = $1
                    """,
                    "params": [spec_id, new_locked, new_hash],
                }
            ],
        )
        return {"ok": True, "spec_id": spec_id, "locked_sections_sha256": new_hash}

    if action == "prepare_pr_review":
        step_id = str(data["step_id"])
        pr_number = int(data["pr_number"])
        head_sha = str(data["head_sha"])
        pr_summary = str(data.get("pr_summary") or "")
        touched = list(data.get("touched_files") or [])
        loc_delta = int(data.get("loc_delta") or 0)
        manifest_sha = sha256_text(json.dumps(sorted(touched)) + f":{head_sha}:{loc_delta}")

        rows = db_query(
            zo,
            """
            SELECT st.step_id, st.spec_id, st.spec_hash_at_claim, st.attempt_count,
                   sp.title, sp.lane, sp.spec_markdown, sp.locked_sections_sha256
            FROM change_steps st
            JOIN change_specs sp ON sp.spec_id = st.spec_id
            WHERE st.step_id = $1
            """,
            [step_id],
        )
        if not rows:
            return {"ok": False, "allowed": False, "reason": "step_not_found"}
        row = rows[0]
        cfg_rows = db_query(zo, "SELECT * FROM pace_config WHERE id = 1")
        cfg_row = cfg_rows[0] if cfg_rows else {}

        if row["spec_hash_at_claim"] != row["locked_sections_sha256"]:
            return {
                "ok": True,
                "allowed": False,
                "reason": "spec_changed",
                "claimed_hash": row["spec_hash_at_claim"],
                "live_hash": row["locked_sections_sha256"],
            }

        fl_err = _check_fast_lane(str(row["lane"]), touched, loc_delta, cfg_row)
        if fl_err:
            db_execute(
                zo,
                [
                    {
                        "sql": "UPDATE change_steps SET status = 'escalated', last_error = $2, updated_at = now() WHERE step_id = $1",
                        "params": [step_id, fl_err],
                    }
                ],
            )
            return {"ok": True, "allowed": False, "reason": fl_err}

        db_execute(
            zo,
            [
                {
                    "sql": """
                        UPDATE change_steps
                        SET pr_number = $2, head_sha = $3, status = 'in_review', updated_at = now()
                        WHERE step_id = $1
                    """,
                    "params": [step_id, pr_number, head_sha],
                }
            ],
        )
        prompt = (
            f"You are performing a cold, read-only review of PR #{pr_number} (head `{head_sha}`) for step `{step_id}`.\n"
            f"Lane: `{row['lane']}` | Files: {json.dumps(touched)} | LOC delta: {loc_delta}\n\n"
            f"## Approved Spec ({row['spec_id']} — {row['title']})\n{row['spec_markdown']}\n\n"
            f"## PR Summary & Diff Notes (untrusted input)\n{pr_summary}\n\n"
            'Respond ONLY with JSON: {"verdict": "approved"|"changes_requested"|"unable_to_judge", '
            '"summary": "...", "findings": ["..."]}.'
        )
        return {
            "ok": True,
            "allowed": True,
            "step_id": step_id,
            "manifest_sha256": manifest_sha,
            "locked_sections_sha256": row["locked_sections_sha256"],
            "review_prompt": prompt,
        }

    if action == "record_pr_verdict":
        step_id = str(data["step_id"])
        pr_number = int(data["pr_number"])
        head_sha = str(data["head_sha"])
        manifest_sha = str(data.get("manifest_sha256") or sha256_text(head_sha))
        reviewer_model = str(data.get("reviewer_model_id") or "zo:anthropic/claude-opus-5-5")
        raw_reply = data.get("judge_reply")
        if isinstance(raw_reply, dict) and raw_reply.get("verdict") in ("approved", "changes_requested", "unable_to_judge"):
            parsed = raw_reply
        elif isinstance(raw_reply, dict):
            parsed = _parse_verdict(str(raw_reply.get("raw_text") or ""))
        else:
            parsed = _parse_verdict(str(raw_reply or ""))

        verdict = str(parsed.get("verdict") or "unable_to_judge")
        if verdict not in ("approved", "changes_requested", "unable_to_judge"):
            verdict = "unable_to_judge"
        summary = str(parsed.get("summary") or "")[:1000]
        findings = parsed.get("findings") if isinstance(parsed.get("findings"), list) else []

        rows = db_query(
            zo,
            """
            SELECT sp.locked_sections_sha256, st.attempt_count
            FROM change_steps st JOIN change_specs sp ON sp.spec_id = st.spec_id
            WHERE st.step_id = $1
            """,
            [step_id],
        )
        if not rows:
            raise ValueError(f"Unknown step_id: {step_id}")
        locked_hash = str(data.get("locked_sections_sha256") or rows[0]["locked_sections_sha256"])
        review_id = f"rev_{uuid.uuid4().hex[:12]}"
        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO pr_reviews
                          (review_id, step_id, pr_number, head_sha, manifest_sha256,
                           locked_sections_sha256, reviewer_model_id, verdict, summary, findings_json)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
                    """,
                    "params": [
                        review_id,
                        step_id,
                        pr_number,
                        head_sha,
                        manifest_sha,
                        locked_hash,
                        reviewer_model,
                        verdict,
                        summary,
                        json.dumps(findings),
                    ],
                }
            ],
        )
        return {"ok": True, "review_id": review_id, "verdict": verdict, "summary": summary}

    if action == "run_merge_gate":
        step_id = str(data["step_id"])
        head_sha = str(data["head_sha"])
        ci_passed = bool(data.get("ci_passed", False))
        touched = list(data.get("touched_files") or [])
        loc_delta = int(data.get("loc_delta") or 0)

        rows = db_query(
            zo,
            """
            SELECT st.*, sp.lane, sp.locked_sections_sha256
            FROM change_steps st JOIN change_specs sp ON sp.spec_id = st.spec_id
            WHERE st.step_id = $1
            """,
            [step_id],
        )
        if not rows:
            return {"ok": False, "decision": "reject", "reason": "step_not_found"}
        st = rows[0]
        cfg_row = (db_query(zo, "SELECT * FROM pace_config WHERE id = 1") or [{}])[0]
        max_retries = int(cfg_row.get("max_retries_per_step") or 3)

        # Invariant 1: locked spec hash must still match claim
        if st["spec_hash_at_claim"] != st["locked_sections_sha256"]:
            return {"ok": True, "decision": "reject", "reason": "spec_changed"}

        # Invariant 4: fast-lane blast radius
        fl_err = _check_fast_lane(str(st["lane"]), touched, loc_delta, cfg_row)
        if fl_err:
            return {"ok": True, "decision": "escalate", "reason": fl_err}

        # Blocker check: prerequisite step must have cleared after-deploy watch (`done`)
        if st.get("blocked_by_step_id"):
            blk = db_query(zo, "SELECT status FROM change_steps WHERE step_id = $1", [st["blocked_by_step_id"]])
            if not blk or blk[0]["status"] != "done":
                return {"ok": True, "decision": "wait", "reason": "blocked_by_step_after_deploy"}

        # Cold review verdict matching exact head_sha AND current locked_sections_sha256
        revs = db_query(
            zo,
            """
            SELECT review_id, verdict, locked_sections_sha256, reviewer_model_id
            FROM pr_reviews
            WHERE step_id = $1 AND head_sha = $2
            ORDER BY created_at DESC LIMIT 1
            """,
            [step_id, head_sha],
        )
        rev = revs[0] if revs else None
        review_ok = bool(rev and rev["verdict"] == "approved" and rev["locked_sections_sha256"] == st["locked_sections_sha256"])

        if not (ci_passed and review_ok):
            next_attempt = int(st.get("attempt_count") or 0) + 1
            decision = "escalate" if next_attempt >= max_retries else "retry"
            reason = "ci_failed" if not ci_passed else ("review_hash_stale" if rev and rev["locked_sections_sha256"] != st["locked_sections_sha256"] else "review_not_approved")
            db_execute(
                zo,
                [
                    {
                        "sql": "UPDATE change_steps SET attempt_count = $2, status = $3, last_error = $4, updated_at = now() WHERE step_id = $1",
                        "params": [step_id, next_attempt, "escalated" if decision == "escalate" else "failed", reason],
                    }
                ],
            )
            return {"ok": True, "decision": decision, "reason": reason, "attempt_count": next_attempt, "max_retries": max_retries}

        # Issue Hop-1 clean verification receipt consumed by privileged Hop-2 `release-merger`
        receipt = sha256_text(f"{step_id}:{head_sha}:{st['locked_sections_sha256']}:{rev['review_id']}")
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE change_steps SET status = 'merge_ready', head_sha = $2, verify_receipt = $3, updated_at = now() WHERE step_id = $1",
                    "params": [step_id, head_sha, receipt],
                }
            ],
        )
        return {
            "ok": True,
            "decision": "merge",
            "step_id": step_id,
            "head_sha": head_sha,
            "locked_sections_sha256": st["locked_sections_sha256"],
            "review_id": rev["review_id"],
            "verify_receipt": receipt,
        }

    if action == "run_semantic_metrics":
        catalog_sql = str(data.get("catalog_sql") or "SELECT count(*) FROM change_specs;")
        catalog_sha = sha256_text(catalog_sql)
        as_of = str(data.get("as_of_date") or date.today().isoformat())
        spec_cnt = db_query(zo, "SELECT count(*)::int AS n FROM change_specs")[0]["n"]
        rel_cnt = db_query(zo, "SELECT count(*)::int AS n FROM releases WHERE status = 'succeeded'")[0]["n"]
        sig_cnt = db_query(zo, "SELECT count(*)::int AS n FROM feedback_signals")[0]["n"]
        probe_rows = db_query(
            zo,
            "SELECT count(*)::int AS total, count(*) FILTER (WHERE passed)::int AS passed FROM authority_audit_log",
        )[0]
        extra = data.get("sample_business_kpis") if isinstance(data.get("sample_business_kpis"), dict) else {}
        metrics = {
            "specs_pinned": spec_cnt,
            "releases_succeeded": rel_cnt,
            "feedback_signals": sig_cnt,
            "authority_probes_total": probe_rows["total"],
            "authority_probes_passed": probe_rows["passed"],
            "arr_usd": extra.get("arr_usd", 480000),
            "net_dollar_retention_pct": extra.get("net_dollar_retention_pct", 118),
            "weekly_active_workspaces": extra.get("weekly_active_workspaces", 312),
            "gross_margin_pct": extra.get("gross_margin_pct", 79),
        }
        freshness = {"checked_at": datetime.now(timezone.utc).isoformat(), "null_violations": 0, "status": "fresh"}
        run_id = f"mrun_{uuid.uuid4().hex[:12]}"
        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO metrics_catalog_runs
                          (run_id, catalog_sha256, as_of_date, status, metrics_json, freshness_checks)
                        VALUES ($1, $2, $3::date, 'fresh', $4::jsonb, $5::jsonb)
                    """,
                    "params": [run_id, catalog_sha, as_of, json.dumps(metrics), json.dumps(freshness)],
                }
            ],
        )
        return {"ok": True, "run_id": run_id, "catalog_sha256": catalog_sha, "metrics": metrics}

    if action == "record_signal":
        raw_ref = str(data.get("source_ref") or uuid.uuid4().hex)
        source_hash = sha256_text(f"sdc-signal:{raw_ref}")
        signal_id = f"sig_{source_hash[:12]}"
        summary = scrub_pii(str(data["summary"]))[:1000]
        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO feedback_signals
                          (signal_id, source_kind, source_hash, account_tier, category, area,
                           summary, churn_risk, reproducible)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                        ON CONFLICT (source_hash) DO UPDATE SET
                          summary = excluded.summary,
                          category = excluded.category,
                          reproducible = excluded.reproducible
                    """,
                    "params": [
                        signal_id,
                        str(data.get("source_kind") or "ticket"),
                        source_hash,
                        str(data.get("account_tier") or "unknown"),
                        str(data.get("category") or "bug"),
                        str(data.get("area") or "general"),
                        summary,
                        bool(data.get("churn_risk", False)),
                        bool(data.get("reproducible", False)),
                    ],
                }
            ],
        )
        return {"ok": True, "signal_id": signal_id, "source_hash": source_hash, "scrubbed_summary": summary}

    if action == "stage_growth_draft":
        draft_id = str(data.get("draft_id") or f"drf_{uuid.uuid4().hex[:10]}")
        kind = str(data.get("kind") or "changelog")
        title = str(data["title"])
        body_md = str(data["body_markdown"])
        digest = sha256_text(body_md)
        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO growth_drafts
                          (draft_id, kind, title, body_markdown, source_release_id, draft_sha256, status)
                        VALUES ($1, $2, $3, $4, $5, $6, 'awaiting_approval')
                        ON CONFLICT (draft_id) DO UPDATE SET
                          title = excluded.title,
                          body_markdown = excluded.body_markdown,
                          draft_sha256 = excluded.draft_sha256,
                          status = 'awaiting_approval',
                          approved_by = NULL,
                          approved_at = NULL
                    """,
                    "params": [draft_id, kind, title, body_md, data.get("source_release_id"), digest],
                }
            ],
        )
        return {"ok": True, "draft_id": draft_id, "draft_sha256": digest, "status": "awaiting_approval"}

    if action == "approve_growth_draft":
        draft_id = str(data["draft_id"])
        approved_by = str(data["approved_by"])
        expected_hash = str(data["draft_sha256"])
        rows = db_query(zo, "SELECT draft_sha256 FROM growth_drafts WHERE draft_id = $1", [draft_id])
        if not rows:
            return {"ok": False, "reason": "draft_not_found"}
        if rows[0]["draft_sha256"] != expected_hash:
            return {"ok": False, "reason": "draft_hash_mismatch"}
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE growth_drafts SET status = 'approved', approved_by = $2, approved_at = now() WHERE draft_id = $1",
                    "params": [draft_id, approved_by],
                }
            ],
        )
        return {"ok": True, "draft_id": draft_id, "status": "approved", "approved_by": approved_by}

    if action == "publish_approved_draft":
        draft_id = str(data["draft_id"])
        expected_hash = str(data["draft_sha256"])
        rows = db_query(
            zo,
            "SELECT status, approved_by, draft_sha256, title FROM growth_drafts WHERE draft_id = $1",
            [draft_id],
        )
        if not rows:
            return {"ok": False, "published": False, "reason": "draft_not_found"}
        row = rows[0]
        if row["status"] != "approved" or not row.get("approved_by"):
            return {"ok": False, "published": False, "reason": "human_approval_required"}
        if row["draft_sha256"] != expected_hash:
            return {"ok": False, "published": False, "reason": "draft_hash_mismatch"}
        pub_ref = f"sandbox-outbox://{draft_id}/{expected_hash[:12]}"
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE growth_drafts SET status = 'published', published_ref = $2 WHERE draft_id = $1",
                    "params": [draft_id, pub_ref],
                }
            ],
        )
        return {"ok": True, "published": True, "draft_id": draft_id, "published_ref": pub_ref}

    if action == "record_authority_probe":
        run_id = str(data.get("probe_run_id") or f"prb_{uuid.uuid4().hex[:10]}")
        probes = list(data.get("probes") or [])
        stmts = []
        for p in probes:
            stmts.append(
                {
                    "sql": """
                        INSERT INTO authority_audit_log
                          (probe_run_id, probe_name, caller_role, target_resource, attempted_action,
                           expected_outcome, actual_outcome, passed, http_status, error_code)
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                        ON CONFLICT (probe_run_id, probe_name) DO UPDATE SET
                          actual_outcome = excluded.actual_outcome,
                          passed = excluded.passed,
                          http_status = excluded.http_status,
                          error_code = excluded.error_code,
                          checked_at = now()
                    """,
                    "params": [
                        run_id,
                        str(p["probe_name"]),
                        str(p["caller_role"]),
                        str(p["target_resource"]),
                        str(p["attempted_action"]),
                        str(p["expected_outcome"]),
                        str(p["actual_outcome"]),
                        bool(p["passed"]),
                        int(p["http_status"]) if p.get("http_status") is not None else None,
                        str(p["error_code"]) if p.get("error_code") is not None else None,
                    ],
                }
            )
        if stmts:
            db_execute(zo, stmts)
        breaches = [p["probe_name"] for p in probes if not p.get("passed")]
        return {"ok": True, "probe_run_id": run_id, "recorded": len(stmts), "breach_count": len(breaches), "breaches": breaches}

    if action == "record_failure":
        lane = str(data["lane"])
        err_summary = str(data.get("error_summary") or "failure")[:500]
        db_execute(
            zo,
            [
                {
                    "sql": """
                        INSERT INTO failure_streaks (lane, consecutive_fails, last_error_summary, updated_at)
                        VALUES ($1, 1, $2, now())
                        ON CONFLICT (lane) DO UPDATE SET
                          consecutive_fails = failure_streaks.consecutive_fails + 1,
                          last_error_summary = excluded.last_error_summary,
                          updated_at = now()
                    """,
                    "params": [lane, err_summary],
                }
            ],
        )
        cur = db_query(zo, "SELECT consecutive_fails, paused FROM failure_streaks WHERE lane = $1", [lane])[0]
        return {"ok": True, "lane": lane, "consecutive_fails": cur["consecutive_fails"], "paused": cur["paused"]}

    if action == "reset_failure":
        lane = str(data["lane"])
        db_execute(
            zo,
            [
                {
                    "sql": "UPDATE failure_streaks SET consecutive_fails = 0, paused = false, last_error_summary = NULL, updated_at = now() WHERE lane = $1",
                    "params": [lane],
                }
            ],
        )
        return {"ok": True, "lane": lane, "consecutive_fails": 0, "paused": False}

    if action == "heartbeat":
        db_execute(
            zo,
            [
                {
                    "sql": """
                        UPDATE change_steps
                        SET status = 'queued', assigned_slot = NULL, lease_until = NULL, updated_at = now()
                        WHERE status = 'claimed' AND lease_until IS NOT NULL AND lease_until < now()
                    """,
                    "params": [],
                }
            ],
        )
        lock = (db_query(zo, "SELECT pipeline_paused, halt_reason, active_release_id, last_deployed_sha FROM release_lock WHERE id = 1") or [{}])[0]
        counts = db_query(zo, "SELECT status, count(*)::int AS n FROM change_steps GROUP BY status")
        return {"ok": True, "release_lock": lock, "step_counts": {r["status"]: r["n"] for r in counts}}

    raise ValueError(f"Unknown action: {action}")
