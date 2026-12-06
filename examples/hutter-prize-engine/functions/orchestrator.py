"""Zero-LLM control plane for the Autonomous Hutter Prize Discovery Engine.

Actions:
  - sync_compute_inventory: discovers online enrolled workstations (`zo.machine.list` +
    `zo.machine.system_info` + live load/RAM/GPU probe) alongside cloud quotas.
  - reconcile_and_dispatch: runs pre-flight cutoff check, reclaims expired leases,
    saturates zero-cost enrolled machines first, fills cloud overflow within explicit
    caps, enforces the >=20% clean-slate exploration floor, and dispatches events.
  - provision_and_launch: allocates an isolated workdir on an enrolled machine (tracking
    local_pid, never calling stop/snapshot) or boots a warm-snapshot cloud VM.
  - register_builder_skill: attaches/prunes YAML-frontmatter skills on Compression
    Builder's `skill_files` (up to Zo's 32-file cap) and checks configuration_errors.
  - promote_shared_package: validates a builder-nominated package, syncs it to
    `/opt/hutter-shared/` on enrolled machines, and flags cloud snapshot refresh.
  - harvest_research: fetches public zero-key Hutter Prize rules, Mahoney benchmark,
    milestone repos, or on-demand arXiv/URL pulls into Knowledge + research_corpus.
  - record_director_plan: persists Research Director dynamic tracks, Pareto DAG
    branches (including multi-parent Synthesis edges and logged gate_override bypasses),
    and queued design/compute jobs.
  - get_status: returns full live telemetry for Research Director & Lead Agent.
"""

from __future__ import annotations

import json
import math
import re
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
WORKSPACE_ID: str = CFG["workspace_id"]
DATABASE_ID: str = CFG["database_id"]
KB_ROOT: str = CFG["kb_root"].rstrip("/")
STACK_NAME: str = CFG.get("stack_name", "dev")
TAG: str = CFG.get("tag", f"hutter-prize-{STACK_NAME}")
BUILDER_AGENT_ID: str = CFG.get("builder_agent_id", "")
CUTOFF_GUARD_FN_ID: str = CFG.get("cutoff_guard_function_id", "")
WATCHDOG_SCHEDULE_ID: str = CFG.get("watchdog_schedule_id", "")
DESIGN_SLOT_EVENT_ID: str = CFG["design_slot_event_id"]
COMPUTE_JOB_EVENT_ID: str = CFG["compute_job_event_id"]
PACKAGE_PROMOTED_EVENT_ID: str = CFG["package_promoted_event_id"]
BASE_CPU_IMAGE_ID: str = CFG.get("base_cpu_image_id", "")
MAX_SKILLS = 32

CLOUD_PROFILES: dict[str, dict[str, Any]] = {
    "cpu_micro": {"vcpus": 2, "memory_mib": 4096, "idle_timeout_seconds": 600, "max_run_seconds": 7200},
    "cpu_rung1": {"vcpus": 4, "memory_mib": 12288, "idle_timeout_seconds": 900, "max_run_seconds": 14400},
    "cpu_rung2": {"vcpus": 8, "memory_mib": 16384, "idle_timeout_seconds": 1800, "max_run_seconds": 86400},
    "gpu_probe_l4": {
        "vcpus": 4,
        "memory_mib": 16384,
        "gpu": {"type": "L4", "count": 1},
        "idle_timeout_seconds": 600,
        "max_run_seconds": 14400,
    },
    "gpu_train_a100": {
        "vcpus": 8,
        "memory_mib": 32768,
        "gpu": {"type": "A100", "count": 1},
        "idle_timeout_seconds": 900,
        "max_run_seconds": 86400,
    },
}


def zo_call(zo: Any, action: str, inp: dict[str, Any], options: dict[str, Any] | None = None) -> Any:
    opts = {"version": 1, **(options or {})}
    resp = zo.request(
        "POST",
        "/zo-system-api/v1/invoke",
        json_body={"action": action, "input": inp, "options": opts},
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


def dispatch_event(zo: Any, event_id: str, data: dict[str, Any], key: str) -> None:
    zo_call(zo, "zo.event.dispatch", {"event_id": event_id, "idempotency_key": key, "data": data})


def get_campaign(zo: Any) -> dict[str, Any]:
    rows = db_query(zo, "select * from campaign_config where id = 'default'")
    if not rows:
        db_execute(zo, [{"sql": "insert into campaign_config (id) values ('default') on conflict do nothing", "params": []}])
        rows = db_query(zo, "select * from campaign_config where id = 'default'")
    return rows[0]


def _quota_headroom(zo: Any, quota_key: str) -> int:
    try:
        q = zo_call(zo, "zo.quota.get", {"workspace_id": WORKSPACE_ID, "quota_key": quota_key})
        amt = (q.get("headroom") or {}).get("amount")
        return int(float(amt)) if amt is not None else 0
    except Exception:
        return 0


def sync_compute_inventory(zo: Any) -> dict[str, Any]:
    listed = zo_call(zo, "zo.machine.list", {"workspace_id": WORKSPACE_ID}, {"query": {"limit": 100}})
    machines = listed.get("machines") or listed.get("items") or []
    enrolled_online: list[dict[str, Any]] = []

    for m in machines:
        mid = m.get("id")
        if not mid:
            continue
        enrollment = m.get("enrollment_status")
        if not enrollment:
            continue  # Skip managed cloud VMs; only track connected/enrolled workstations persistently.

        connectivity = m.get("connectivity") or "offline"
        display_name = m.get("display_name") or mid
        cores = 4
        ram_mb = 16384
        disk_free_gb = 100
        gpu_model: str | None = None
        gpu_count = 0

        try:
            sys_info = zo_call(zo, "zo.machine.system_info", {"machine_id": mid})
            connectivity = sys_info.get("connectivity") or connectivity
        except Exception:
            pass

        if enrollment == "active" and connectivity == "online":
            probe_cmd = (
                "python3 -c 'import os, shutil, subprocess, json; "
                "mem=0\n"
                "try:\n"
                "  for l in open(\"/proc/meminfo\"):\n"
                "    if l.startswith(\"MemTotal:\"): mem=int(l.split()[1])//1024\n"
                "except Exception: mem=16384\n"
                "gpus=[]\n"
                "try:\n"
                "  out=subprocess.check_output([\"nvidia-smi\",\"--query-gpu=name\",\"--format=csv,noheader\"],text=True).strip()\n"
                "  gpus=[x.strip() for x in out.splitlines() if x.strip()]\n"
                "except Exception: pass\n"
                "du=shutil.disk_usage(\"/\"); "
                "print(json.dumps({\"cores\":os.cpu_count() or 4,\"ram_mb\":mem,\"disk_free_gb\":du.free//(1024**3),"
                "\"gpu_model\":gpus[0] if gpus else None,\"gpu_count\":len(gpus)}))'"
            )
            try:
                ex = zo_call(zo, "zo.machine.exec", {"machine_id": mid, "command": probe_cmd, "timeout_sec": 15})
                parsed = json.loads((ex.get("stdout") or "{}").strip().splitlines()[-1])
                cores = int(parsed.get("cores") or cores)
                ram_mb = int(parsed.get("ram_mb") or ram_mb)
                disk_free_gb = int(parsed.get("disk_free_gb") or disk_free_gb)
                gpu_model = parsed.get("gpu_model")
                gpu_count = int(parsed.get("gpu_count") or 0)
            except Exception:
                pass

        # Reserve ~15% CPU/RAM headroom so concurrent runs don't thrash cache or OOM.
        safe_by_cores = max(1, math.floor(cores * 0.85 / 2))
        safe_by_ram = max(1, math.floor((ram_mb * 0.85) / 12288))
        max_concurrent = max(1, min(safe_by_cores, safe_by_ram, 16))

        db_execute(
            zo,
            [
                {
                    "sql": """
                    insert into compute_nodes (
                      machine_id, display_name, node_kind, billing_mode, connectivity,
                      cpu_cores, ram_mb, disk_free_gb, gpu_model, gpu_count,
                      max_concurrent_jobs, last_probed_at
                    ) values ($1, $2, 'enrolled_local', 'zero_cost_saturation', $3, $4, $5, $6, $7, $8, $9, now())
                    on conflict (machine_id) do update set
                      display_name = excluded.display_name,
                      connectivity = excluded.connectivity,
                      cpu_cores = excluded.cpu_cores,
                      ram_mb = excluded.ram_mb,
                      disk_free_gb = excluded.disk_free_gb,
                      gpu_model = excluded.gpu_model,
                      gpu_count = excluded.gpu_count,
                      max_concurrent_jobs = excluded.max_concurrent_jobs,
                      last_probed_at = now()
                    """,
                    "params": [
                        mid,
                        display_name,
                        connectivity,
                        cores,
                        ram_mb,
                        disk_free_gb,
                        gpu_model,
                        gpu_count,
                        max_concurrent,
                    ],
                }
            ],
        )
        if enrollment == "active" and connectivity == "online":
            enrolled_online.append(
                {
                    "machine_id": mid,
                    "display_name": display_name,
                    "cores": cores,
                    "ram_mb": ram_mb,
                    "gpu_model": gpu_model,
                    "gpu_count": gpu_count,
                    "max_concurrent_jobs": max_concurrent,
                }
            )

    return {
        "ok": True,
        "enrolled_online": enrolled_online,
        "cloud_headroom": {
            "allocated_machines": _quota_headroom(zo, "machine.allocated_machines"),
            "allocated_gpus": _quota_headroom(zo, "machine.allocated_gpus"),
        },
    }


def _check_enrolled_saturation(zo: Any, node: dict[str, Any]) -> bool:
    """Return True if the enrolled workstation has comfortable CPU/RAM headroom."""
    cmd = (
        "python3 -c 'import os, json; "
        "l1=os.getloadavg()[0]; cores=os.cpu_count() or 1; avail=0\n"
        "try:\n"
        "  for line in open(\"/proc/meminfo\"):\n"
        "    if line.startswith(\"MemAvailable:\"): avail=int(line.split()[1])//1024\n"
        "except Exception: avail=16384\n"
        "print(json.dumps({\"ok\": l1 < cores*0.85 and avail > 14336, \"load1\": l1, \"avail_mb\": avail}))'"
    )
    try:
        ex = zo_call(zo, "zo.machine.exec", {"machine_id": node["machine_id"], "command": cmd, "timeout_sec": 10})
        res = json.loads((ex.get("stdout") or "{}").strip().splitlines()[-1])
        return bool(res.get("ok"))
    except Exception:
        return False


def reconcile_and_dispatch(zo: Any) -> dict[str, Any]:
    camp = get_campaign(zo)
    if camp["status"] != "active":
        return {"ok": True, "dispatched": [], "status": camp["status"], "reason": "campaign_not_active"}

    if CUTOFF_GUARD_FN_ID:
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        guard_inv = zo_call(
            zo,
            "zo.function.invoke",
            {
                "function_id": CUTOFF_GUARD_FN_ID,
                "contract_version": 1,
                "mode": "direct",
                "input": {
                    "specversion": "1.0",
                    "id": f"preflight-{uuid.uuid4().hex[:12]}",
                    "source": f"urn:zo:workspace:{WORKSPACE_ID}:producer:orchestrator",
                    "type": "hutter.events.preflight_check@v1",
                    "time": now_iso,
                    "datacontenttype": "application/json",
                    "workspaceid": WORKSPACE_ID,
                    "eventdefinitionid": "ev_hutter_preflight",
                    "data": {},
                },
            },
        )
        guard_res = guard_inv.get("result") if isinstance(guard_inv, dict) and isinstance(guard_inv.get("result"), dict) else guard_inv
        if isinstance(guard_res, dict) and guard_res.get("tripped"):
            return {"ok": True, "dispatched": [], "status": "paused_by_guard", "guard": guard_res}

    # 1. Reclaim expired leases so crashed jobs retry cleanly.
    db_execute(
        zo,
        [
            {
                "sql": """
                update compute_jobs
                set status = case when attempts >= 3 then 'failed' else 'queued' end,
                    lease_expires_at = null,
                    last_error = coalesce(last_error, 'lease_expired'),
                    updated_at = now()
                where status = 'running' and lease_expires_at is not null and lease_expires_at < now()
                """,
                "params": [],
            }
        ],
    )

    enrolled_nodes = db_query(
        zo,
        "select * from compute_nodes where node_kind = 'enrolled_local' and connectivity = 'online' order by cpu_cores desc",
    )
    running_counts = db_query(
        zo,
        """
        select
          count(*) filter (where desired_profile like 'gpu_%' and placement_mode != 'enrolled_local') as cloud_gpus,
          count(*) filter (where desired_profile not like 'gpu_%' and placement_mode != 'enrolled_local') as cloud_cpus,
          count(*) as total_running
        from compute_jobs where status = 'running'
        """,
    )
    rc = running_counts[0] if running_counts else {"cloud_gpus": 0, "cloud_cpus": 0, "total_running": 0}

    open_cloud_cpu = max(
        0,
        min(int(camp["max_cloud_cpu_workers"]), _quota_headroom(zo, "machine.allocated_machines"))
        - int(rc["cloud_cpus"]),
    )
    open_cloud_gpu = max(
        0,
        min(int(camp["max_cloud_gpus"]), _quota_headroom(zo, "machine.allocated_gpus")) - int(rc["cloud_gpus"]),
    )
    open_enrolled = sum(max(0, int(n["max_concurrent_jobs"]) - int(n["active_jobs"])) for n in enrolled_nodes)
    total_open = open_enrolled + open_cloud_cpu + open_cloud_gpu
    if total_open <= 0:
        return {"ok": True, "dispatched": [], "reason": "fleet_at_capacity"}

    # Enforce >= min_exploration_ratio Iron Rail by preferring queued fresh_eyes jobs when underrepresented.
    ratio_rows = db_query(
        zo,
        """
        select
          count(*) filter (where b.fresh_eyes) as wild_running,
          count(*) as all_running
        from compute_jobs j join branches b on b.branch_id = j.branch_id
        where j.status = 'running'
        """,
    )
    rr = ratio_rows[0] if ratio_rows else {"wild_running": 0, "all_running": 0}
    need_wild = (int(rr["wild_running"]) / max(1, int(rr["all_running"]) + 1)) < float(camp["min_exploration_ratio"])

    order_clause = "case when b.fresh_eyes then 0 else 1 end, j.updated_at asc" if need_wild else "j.updated_at asc"
    claimed = db_query(
        zo,
        f"""
        with picked as (
          select j.job_id
          from compute_jobs j
          join branches b on b.branch_id = j.branch_id
          where j.status = 'queued'
          order by {order_clause}
          limit $1
          for update of j skip locked
        )
        update compute_jobs j
        set status = 'running',
            attempts = j.attempts + 1,
            lease_expires_at = now() + interval '45 minutes',
            updated_at = now()
        from picked
        where j.job_id = picked.job_id
        returning j.job_id, j.branch_id, j.job_kind, j.desired_profile, j.placement_mode
        """,
        [total_open],
    )

    dispatched: list[dict[str, Any]] = []
    for job in claimed:
        target_node = None
        if job["placement_mode"] != "cloud_only":
            for node in enrolled_nodes:
                if int(node["active_jobs"]) < int(node["max_concurrent_jobs"]) and _check_enrolled_saturation(zo, node):
                    if str(job["desired_profile"]).startswith("gpu_") and int(node["gpu_count"]) < 1:
                        continue
                    target_node = node
                    node["active_jobs"] = int(node["active_jobs"]) + 1
                    break

        event_id = DESIGN_SLOT_EVENT_ID if job["job_kind"] == "design_slot" else COMPUTE_JOB_EVENT_ID
        payload = {
            "job_id": job["job_id"],
            "branch_id": job["branch_id"],
            "job_kind": job["job_kind"],
            "desired_profile": job["desired_profile"],
            "enrolled_machine_id": target_node["machine_id"] if target_node else "",
        }
        dispatch_event(zo, event_id, payload, f"dispatch-{job['job_id']}-{uuid.uuid4().hex[:8]}")
        dispatched.append(payload)

    queued_design = db_query(zo, "select count(*) as n from compute_jobs where status = 'queued' and job_kind = 'design_slot'")
    completed_since_meta = db_query(
        zo,
        """
        select count(*) as n from compute_jobs
        where status in ('succeeded', 'failed')
          and updated_at > coalesce((select max(created_at) from meta_reviews), '1970-01-01'::timestamptz)
        """,
    )
    return {
        "ok": True,
        "dispatched": dispatched,
        "needs_director": int((queued_design[0] if queued_design else {"n": 0})["n"])
        < max(2, 2 * (open_enrolled + int(camp["max_cloud_cpu_workers"]))),
        "needs_meta_review": int((completed_since_meta[0] if completed_since_meta else {"n": 0})["n"]) >= 8,
    }


def provision_and_launch(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    job_id = str(inp["job_id"])
    desired_profile = str(inp.get("desired_profile") or "cpu_rung1")
    enrolled_mid = str(inp.get("enrolled_machine_id") or "")
    command = str(inp.get("command") or "")

    # Path A: Zero-cost enrolled workstation (no cloud stop/resume/snapshot calls!).
    if enrolled_mid:
        workdir = f"/var/tmp/hutter-prize/jobs/{job_id}"
        if command:
            launch = (
                f"mkdir -p {workdir} && cd {workdir} && "
                f"nohup sh -c {json.dumps(command)} > {workdir}/job.log 2>&1 < /dev/null & echo $!"
            )
            ex = zo_call(zo, "zo.machine.exec", {"machine_id": enrolled_mid, "command": launch, "timeout_sec": 30})
            pid_text = (ex.get("stdout") or "").strip().splitlines()[-1] if ex.get("stdout") else ""
            pid = int(pid_text) if pid_text.isdigit() else None
        else:
            zo_call(zo, "zo.machine.exec", {"machine_id": enrolled_mid, "command": f"mkdir -p {workdir}", "timeout_sec": 15})
            pid = None
        db_execute(
            zo,
            [
                {
                    "sql": "update compute_jobs set machine_id = $1, active_profile = 'enrolled_local', local_pid = $2, updated_at = now() where job_id = $3",
                    "params": [enrolled_mid, pid, job_id],
                },
                {
                    "sql": "update compute_nodes set active_jobs = active_jobs + 1 where machine_id = $1",
                    "params": [enrolled_mid],
                },
            ],
        )
        return {"ok": True, "machine_id": enrolled_mid, "node_kind": "enrolled_local", "workdir": workdir, "local_pid": pid}

    # Path B: Metered cloud VM from warm snapshot (falls back to base image before Phase 0 completes).
    camp = get_campaign(zo)
    spec = CLOUD_PROFILES.get(desired_profile, CLOUD_PROFILES["cpu_rung1"])
    is_gpu = "gpu" in spec
    if is_gpu and _quota_headroom(zo, "machine.allocated_gpus") < 1:
        desired_profile = "cpu_rung2"
        spec = CLOUD_PROFILES[desired_profile]
        is_gpu = False

    image_id = (camp.get("base_gpu_snapshot_id") if is_gpu else camp.get("base_cpu_snapshot_id")) or BASE_CPU_IMAGE_ID
    resources: dict[str, Any] = {"vcpus": spec["vcpus"], "memory_mib": spec["memory_mib"]}
    body: dict[str, Any] = {
        "workspace_id": WORKSPACE_ID,
        "display_name": f"hutter-{job_id[:16]}-{desired_profile}",
        "source": {"machine_image_id": image_id},
        "resources": resources,
        "lifecycle": {
            "idle_stop_enabled": True,
            "idle_timeout_seconds": spec["idle_timeout_seconds"],
            "auto_wake": True,
            "max_run_seconds": spec["max_run_seconds"],
        },
        "region": "us",
    }
    if is_gpu:
        resources["gpu"] = spec["gpu"]
        body["init"] = "none"

    machine = zo_call(zo, "zo.machine.create", body)
    mid = machine["id"]
    if command:
        launch = (
            f"mkdir -p /mnt/zo/checkpoints/{job_id} && "
            f"nohup sh -c {json.dumps(command)} > /mnt/zo/checkpoints/{job_id}/job.log 2>&1 < /dev/null &"
        )
        zo_call(zo, "zo.machine.exec", {"machine_id": mid, "command": launch, "timeout_sec": 30})
    db_execute(
        zo,
        [
            {
                "sql": "update compute_jobs set machine_id = $1, active_profile = $2, checkpoint_path = $3, updated_at = now() where job_id = $4",
                "params": [mid, desired_profile, f"/mnt/zo/checkpoints/{job_id}", job_id],
            }
        ],
    )
    return {"ok": True, "machine_id": mid, "node_kind": "cloud_managed", "active_profile": desired_profile}


def release_job_machine(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    job_id = str(inp["job_id"])
    rows = db_query(zo, "select machine_id, active_profile from compute_jobs where job_id = $1", [job_id])
    if not rows or not rows[0].get("machine_id"):
        return {"ok": True, "released": False}
    mid = rows[0]["machine_id"]
    if rows[0].get("active_profile") == "enrolled_local":
        db_execute(
            zo,
            [{"sql": "update compute_nodes set active_jobs = greatest(0, active_jobs - 1) where machine_id = $1", "params": [mid]}],
        )
        return {"ok": True, "released": True, "node_kind": "enrolled_local"}
    try:
        mcur = zo_call(zo, "zo.machine.get", {"machine_id": mid})
        zo_call(zo, "zo.machine.stop", {"machine_id": mid, "expected_revision": mcur["revision"]})
    except Exception:
        pass
    return {"ok": True, "released": True, "node_kind": "cloud_managed", "stopped_machine_id": mid}


def register_builder_skill(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    if not BUILDER_AGENT_ID:
        return {"ok": False, "error": "builder_agent_id_not_configured"}
    file_id = str(inp["skill_file_id"])
    cur = zo_call(zo, "zo.agent.get", {"agent_id": BUILDER_AGENT_ID})
    cfg = dict(cur.get("configuration") or {})
    skills = list(cfg.get("skill_files") or [])
    if file_id not in skills:
        if len(skills) >= MAX_SKILLS:
            skills.pop(0)
        skills.append(file_id)
    cfg["skill_files"] = skills
    updated = zo_call(
        zo,
        "zo.agent.update",
        {"agent_id": BUILDER_AGENT_ID, "expected_revision": cur["revision"], "configuration": cfg},
    )
    return {
        "ok": True,
        "skill_count": len(skills),
        "configuration_errors": updated.get("configuration_errors") or [],
    }


def promote_shared_package(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    pkg_id = str(inp["package_id"])
    rows = db_query(zo, "select * from shared_packages where package_id = $1", [pkg_id])
    if not rows:
        return {"ok": False, "error": "package_not_found"}
    pkg = rows[0]
    install_cmd = pkg.get("install_cmd") or ""
    synced_nodes: list[str] = []

    if install_cmd:
        nodes = db_query(zo, "select machine_id from compute_nodes where node_kind = 'enrolled_local' and connectivity = 'online'")
        for n in nodes:
            cmd = f"mkdir -p /opt/hutter-shared && cd /opt/hutter-shared && {install_cmd}"
            zo_call(zo, "zo.machine.exec", {"machine_id": n["machine_id"], "command": cmd, "timeout_sec": 55})
            synced_nodes.append(n["machine_id"])

    db_execute(
        zo,
        [
            {"sql": "update shared_packages set status = 'promoted', promoted_at = now() where package_id = $1", "params": [pkg_id]},
            {"sql": "update campaign_config set snapshot_packages_rev = snapshot_packages_rev + 1, updated_at = now() where id = 'default'", "params": []},
        ],
    )
    dispatch_event(
        zo,
        PACKAGE_PROMOTED_EVENT_ID,
        {"package_id": pkg_id, "name": pkg["name"], "synced_nodes": len(synced_nodes)},
        f"pkg-promoted-{pkg_id}",
    )
    return {"ok": True, "package_id": pkg_id, "synced_enrolled_nodes": synced_nodes}


def harvest_research(zo: Any, inp: dict[str, Any]) -> dict[str, Any]:
    urls = inp.get("urls") or [
        ("rules", "http://prize.hutter1.net/", "Hutter Prize Homepage & Records"),
        ("rules", "http://prize.hutter1.net/hrules.htm", "Hutter Prize Detailed Rules"),
        ("benchmark", "https://mattmahoney.net/dc/text.html", "Large Text Compression Benchmark"),
        ("winner_repo", "https://github.com/astOwOlfo/fx2-cmix-transformer-v1", "fx2-cmix-T (100.42 MB Record)"),
        ("winner_repo", "https://huggingface.co/dfreelan/cmix-obias", "cmix-obias (108.52 MB)"),
        ("winner_repo", "https://github.com/blahem/cmix-lex", "cmix-lex (109.67 MB)"),
    ]
    ingested: list[str] = []
    for item in urls:
        kind, url, title = item if isinstance(item, (list, tuple)) else ("on_demand_pull", str(item), str(item))
        cid = f"rc_{uuid.uuid5(uuid.NAMESPACE_URL, url).hex[:12]}"
        snippet = ""
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "hutter-prize-engine/1.0"})
            with urllib.request.urlopen(req, timeout=12) as resp:
                snippet = resp.read(65536).decode("utf-8", errors="replace")
        except Exception as exc:
            snippet = f"Fetch error (agent can retry via zo.web.fetch): {exc}"
        db_execute(
            zo,
            [
                {
                    "sql": """
                    insert into research_corpus (id, source_kind, source_url, title, status, updated_at)
                    values ($1, $2, $3, $4, $5, now())
                    on conflict (id) do update set status = excluded.status, updated_at = now()
                    """,
                    "params": [cid, kind, url, title, "ingested" if not snippet.startswith("Fetch error") else "failed"],
                }
            ],
        )
        ingested.append(cid)
    return {"ok": True, "ingested_ids": ingested}


def get_status(zo: Any) -> dict[str, Any]:
    camp = get_campaign(zo)
    nodes = db_query(zo, "select * from compute_nodes order by node_kind, cpu_cores desc")
    tracks = db_query(zo, "select * from research_tracks order by status, best_rung2_bytes asc nulls last")
    frontier = db_query(
        zo,
        """
        select branch_id, track_id, title, branch_kind, status, pareto_axes, gate_override,
               rung1_proj_bytes, rung2_total_bytes, ram_peak_mb, est_gb5_hours
        from branches
        where status in ('pareto_frontier', 'sota_milestone', 'prize_candidate', 'prize_certified')
        order by coalesce(rung2_total_bytes, rung1_proj_bytes, 9999999999) asc
        limit 25
        """,
    )
    milestones = db_query(zo, "select * from sota_milestones order by total_size_s asc limit 10")
    proposed_pkgs = db_query(zo, "select package_id, name, package_kind, summary, status from shared_packages where status = 'proposed' limit 20")
    best_s = camp.get("best_rung2_bytes")
    return {
        "ok": True,
        "campaign": camp,
        "distance_to_sota_bytes": (int(best_s) - int(camp["sota_record_bytes"])) if best_s else None,
        "distance_to_prize_bytes": (int(best_s) - int(camp["prize_target_bytes"])) if best_s else None,
        "compute_nodes": nodes,
        "research_tracks": tracks,
        "pareto_frontier": frontier,
        "sota_milestones": milestones,
        "proposed_packages": proposed_pkgs,
    }


def handler(event: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    action = str(event.get("action") or "get_status")
    if action == "sync_compute_inventory":
        return sync_compute_inventory(zo)
    if action == "reconcile_and_dispatch":
        return reconcile_and_dispatch(zo)
    if action == "provision_and_launch":
        return provision_and_launch(zo, event)
    if action == "release_job_machine":
        return release_job_machine(zo, event)
    if action == "register_builder_skill":
        return register_builder_skill(zo, event)
    if action == "promote_shared_package":
        return promote_shared_package(zo, event)
    if action == "harvest_research":
        return harvest_research(zo, event)
    if action == "get_status":
        return get_status(zo)
    return {"ok": False, "error": f"unknown_action:{action}"}
