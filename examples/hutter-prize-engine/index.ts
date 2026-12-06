/**
 * Autonomous Hutter Prize Discovery Engine on Zo Cloud (`@zo/pulumi`).
 *
 * Declaratively stands up the entire durable skeleton in parallel:
 *   - Postgres 18 state spine (12 tables: campaign_config, compute_nodes,
 *     research_corpus, research_tracks, Pareto DAG branches + branch_parents,
 *     shared_packages, micro_probes, compute_jobs, meta_reviews, sota_milestones,
 *     certifications)
 *   - Knowledge folders, living docs (preserveIfModified: true), & 4 starter skills
 *   - Base cloud Ubuntu 24.04 machine image + optional sealed GitHub/HF connections
 *   - Least-privilege runtime service account, 5 custom CloudEvents, paused watchdog
 *   - 6 zero-LLM Python 3.12 Functions (orchestrator, ladder evaluator, cold certifier,
 *     auto-recharge-safe cutoff guard, event router, authenticated review console)
 *   - 7 separated Agents (Tier 1 Gemini 4 Neon xhigh / Tier 2 GPT-6 Luna medium)
 *   - Full least-privilege ZoGrant matrix + 5 multi-step Workflows + Subscriptions + Website
 *
 * See README.md and scripts/bootstrap.sh for the exact boundary of imperative steps
 * that cannot be expressed declaratively in Pulumi (protected `hutter-cert-vault`
 * folder creation, enrolled hardware staging, warm snapshot baking, and verification drills).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  GENERIC_ENVELOPE_SCHEMA,
  GENERIC_OUTPUT_SCHEMA,
  ZoAgent,
  ZoConnection,
  ZoDatabase,
  ZoEvent,
  ZoFolder,
  ZoFunction,
  ZoGrant,
  ZoKnowledgeFile,
  ZoMachineImage,
  ZoSchedule,
  ZoServiceAccount,
  ZoSubscription,
  ZoWebsite,
  ZoWorkflow,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("hutter");
const stackName = pulumi.getStack();
const safeIdent = stackName.toLowerCase().replace(/[^a-z0-9_]/g, "_");
const safeSlug = stackName.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
const tag = `hutter-prize-${safeSlug}`;

// Configurable defaults (override via `pulumi config set hutter:<key> <val>`)
const deepModel = cfg.get("deepModel") || "zo:google/gemini-4-neon";
const deepReasoning = cfg.get("deepReasoning") || "xhigh";
const fastModel = cfg.get("fastModel") || "zo:openai/gpt-6-luna";
const fastReasoning = cfg.get("fastReasoning") || "medium";
const maxCloudCpuWorkers = cfg.getNumber("maxCloudCpuWorkers") ?? 4;
const maxCloudGpus = cfg.getNumber("maxCloudGpus") ?? 2;
const spendCapUsd = cfg.getNumber("spendCapUsd") ?? 500;
const balanceFloorUsd = cfg.getNumber("balanceFloorUsd") ?? 25;
const prizeTargetBytes = cfg.getNumber("prizeTargetBytes") ?? 99_420_425;
const watchdogActive = cfg.getBoolean("watchdogActive") ?? false;
const githubPatSecret = cfg.getSecret("githubPat");
const hfTokenSecret = cfg.getSecret("hfToken");

const kbRoot = `/workspace/HutterPrize-${stackName}`;
const baseSchemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const seededSchemaSql = [
  baseSchemaSql,
  `-- Sync stack config defaults into campaign_config (non-destructive on runtime fields)`,
  `update campaign_config set`,
  `  prize_target_bytes = ${Math.floor(prizeTargetBytes)},`,
  `  max_cloud_cpu_workers = ${Math.floor(maxCloudCpuWorkers)},`,
  `  max_cloud_gpus = ${Math.floor(maxCloudGpus)},`,
  `  spend_cap_usd = ${spendCapUsd},`,
  `  balance_floor_usd = ${balanceFloorUsd}`,
  `where id = 'default' and status = 'harvesting';`,
].join("\n");

const NULLABLE_STR = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_INT = { anyOf: [{ type: "integer" }, { type: "null" }] };
const NULLABLE_NUM = { anyOf: [{ type: "number" }, { type: "null" }] };
const NULLABLE_BOOL = { anyOf: [{ type: "boolean" }, { type: "null" }] };

// ============================================================================
// 1. STATE PLANE (Postgres 18 + Knowledge Layout + Living Docs + Starter Skills)
// ============================================================================

const stateDb = new ZoDatabase("hutter-research-db", {
  auth,
  displayName: `Hutter Prize Research DB (${stackName})`,
  description:
    "Durable state spine for campaign config, enrolled+cloud compute inventory, dynamic tracks, multi-parent Pareto DAG, shared packages, SOTA milestones, and Rung 3 certifications.",
  schemaSql: seededSchemaSql,
  tag,
});

const rootFolder = new ZoFolder("hutter-kb-root", { auth, folderPath: kbRoot });
const libraryFolder = new ZoFolder("hutter-kb-library", { auth, folderPath: `${kbRoot}/library` }, { dependsOn: [rootFolder] });
const profilesFolder = new ZoFolder("hutter-kb-profiles", { auth, folderPath: `${kbRoot}/profiles` }, { dependsOn: [rootFolder] });
const skillsFolder = new ZoFolder("hutter-kb-skills", { auth, folderPath: `${kbRoot}/skills` }, { dependsOn: [rootFolder] });
const packagesFolder = new ZoFolder("hutter-kb-packages", { auth, folderPath: `${kbRoot}/packages` }, { dependsOn: [rootFolder] });
const candidatesFolder = new ZoFolder("hutter-kb-candidates", { auth, folderPath: `${kbRoot}/candidates` }, { dependsOn: [rootFolder] });
const setupFolder = new ZoFolder("hutter-kb-setup", { auth, folderPath: `${kbRoot}/setup` }, { dependsOn: [rootFolder] });

// Agent-evolving living docs use `preserveIfModified: true` so subsequent `pulumi up` runs
// never overwrite accretive learning or recorded SOTA milestones.
const directorNotesDoc = new ZoKnowledgeFile(
  "hutter-director-notes",
  {
    auth,
    parentPath: kbRoot,
    fileName: "DIRECTOR_NOTES.md",
    preserveIfModified: true,
    content: [
      "# Research Director — Evolving Priors & Soft Heuristics",
      "",
      "_Maintained freely by the Research Director as evidence accumulates._",
      "",
      "- **Target bars:** July 2026 SOTA is `100,424,672` B (`fx2-cmix-T`). Crossing `< 100,424,672` B logs a conspicuous milestone without halting; halt only after certifying `< 99,420,425` B (1% prize bar).",
      "- **Hardware awareness:** Saturate online enrolled workstations first (`$0` compute cost, no 24h cap); reserve metered cloud VMs for overflow and cloud GPUs.",
      "- **Soft goal-line heuristic:** Once SOTA is beaten, weigh shifting heavier effort toward composing orthogonal Pareto wins (preprocessing + CPU speedups + quantized neural models + 1x archive weight packing) to close the gap past `99,420,425` B.",
      "- **Adaptive test gates:** Rung 1 is the default cheap filter, not a prison — break out with a logged `gate_override` when a bet or clean SIMD win clearly warrants jumping from Rung 0 straight to Rung 2.",
      "",
    ].join("\n"),
  },
  { dependsOn: [rootFolder] },
);

const playbookDoc = new ZoKnowledgeFile(
  "hutter-living-playbook",
  {
    auth,
    parentPath: kbRoot,
    fileName: "PLAYBOOK.md",
    preserveIfModified: true,
    content: [
      "# Living Playbook",
      "",
      "_Curated solely by Meta-Critic & Playbook Editor (<= 2,500 words). Builders read this on normal slots (omitted on fresh_eyes slots) and never edit it directly._",
      "",
      "## Verified Byte-Budget Laws",
      "- Every MB embedded in both `comp9` and `decomp9` costs ~2 MB against `S`; packing weights once inside `archive9.bhm` cuts that penalty in half.",
      "- Cutting CPU runtime in half buys a 2x larger neural predictor inside the `70,000 / T` Geekbench-5 hours ceiling.",
      "- Offline-trained neural models must always be checked on held-out `enwik9_val100` so small-slice memorization never creates fake Rung 1 wins.",
      "",
      "## Graveyard of Disproven Ideas",
      "_(Populated automatically from pruned branch autopsies and failed certifications.)_",
      "",
    ].join("\n"),
  },
  { dependsOn: [rootFolder] },
);

const sotaMilestonesDoc = new ZoKnowledgeFile(
  "hutter-sota-milestones",
  {
    auth,
    parentPath: kbRoot,
    fileName: "SOTA_MILESTONES.md",
    preserveIfModified: true,
    content: [
      "# Conspicuous SOTA Milestones (< 100,424,672 B)",
      "",
      "_Append-only record written exclusively by deterministic evaluation code whenever a full 1 GB `enwik9` run beats July 2026 SOTA (`fx2-cmix-T`, `100,424,672` B). Fleet continues running until `< 99,420,425` B is cold-certified._",
      "",
      "- **Current bar to beat (SOTA):** `100,424,672` bytes (`fx2-cmix-T`, July 24, 2026)",
      "- **Halt target (1% Prize):** `< 99,420,425` bytes",
      "",
    ].join("\n"),
  },
  { dependsOn: [rootFolder] },
);

const loadSkill = (name: string) => fs.readFileSync(path.join(__dirname, "skills", name), "utf8");

const skillCompression = new ZoKnowledgeFile(
  "hutter-skill-compression",
  { auth, parentPath: `${kbRoot}/skills`, fileName: "compression-engineering.md", content: loadSkill("compression-engineering.md"), preserveIfModified: true },
  { dependsOn: [skillsFolder] },
);
const skillSimd = new ZoKnowledgeFile(
  "hutter-skill-simd",
  { auth, parentPath: `${kbRoot}/skills`, fileName: "cpu-simd-kernels.md", content: loadSkill("cpu-simd-kernels.md"), preserveIfModified: true },
  { dependsOn: [skillsFolder] },
);
const skillNeural = new ZoKnowledgeFile(
  "hutter-skill-neural",
  { auth, parentPath: `${kbRoot}/skills`, fileName: "neural-quantization.md", content: loadSkill("neural-quantization.md"), preserveIfModified: true },
  { dependsOn: [skillsFolder] },
);
const skillAudit = new ZoKnowledgeFile(
  "hutter-skill-audit",
  { auth, parentPath: `${kbRoot}/skills`, fileName: "hutter-rules-audit.md", content: loadSkill("hutter-rules-audit.md"), preserveIfModified: true },
  { dependsOn: [skillsFolder] },
);

// ============================================================================
// 2. BASE CLOUD IMAGE, OPTIONAL CONNECTIONS, SERVICE ACCOUNT, EVENTS & SCHEDULE
// ============================================================================

const baseCpuImage = new ZoMachineImage("hutter-base-ubuntu-image", {
  auth,
  displayName: `Hutter Base Ubuntu 24.04 (${stackName})`,
  description: "Public Ubuntu 24.04 base image imported once for baking enwik9-base snapshots and air-gapped Rung 3 certification VMs.",
  visibility: "workspace",
  source: { kind: "registry", ref: "docker.io/library/ubuntu:24.04" },
  adoptExisting: true,
  tag,
});

const githubConnection = githubPatSecret
  ? new ZoConnection("hutter-github-pat", {
      auth,
      displayName: `Hutter Research GitHub PAT (${stackName})`,
      description: "Optional sealed GitHub PAT raising public repo harvest limits from 60/hr to 5,000/hr.",
      visibility: "protected",
      domain: "github.com",
      values: { token: githubPatSecret },
      tag,
    })
  : undefined;

const hfConnection = hfTokenSecret
  ? new ZoConnection("hutter-hf-token", {
      auth,
      displayName: `Hutter Research HF Token (${stackName})`,
      description: "Optional sealed Hugging Face token for downloading milestone model repos.",
      visibility: "protected",
      domain: "huggingface.co",
      values: { token: hfTokenSecret },
      tag,
    })
  : undefined;

const runtimeSa = new ZoServiceAccount("hutter-runner-sa", {
  auth,
  name: `hutter-runner-sa-${safeSlug}`,
  description: "Least-privilege runtime service account driving scheduled ticks, workflows, and billing guards.",
  tag,
});

const designSlotEvent = new ZoEvent("hutter-event-design-slot", {
  auth,
  name: `hutter_${safeIdent}.design_slot`,
  displayName: `Hutter Design Slot Dispatched (${stackName})`,
  description: "Dispatched when a fast 5-20m agent design turn is claimed.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["job_id", "branch_id", "job_kind", "desired_profile"],
    properties: {
      job_id: { type: "string", maxLength: 80 },
      branch_id: { type: "string", maxLength: 80 },
      job_kind: { type: "string", maxLength: 40 },
      desired_profile: { type: "string", maxLength: 40 },
      enrolled_machine_id: { type: "string", maxLength: 80 },
    },
  },
  filterPaths: ["/job_id", "/branch_id"],
  tag,
});

const computeJobEvent = new ZoEvent("hutter-event-compute-job", {
  auth,
  name: `hutter_${safeIdent}.compute_job_claimed`,
  displayName: `Hutter Async Compute Job Claimed (${stackName})`,
  description: "Dispatched to run decoupled multi-hour CPU/GPU compute at zero LLM tokens.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["job_id", "branch_id", "job_kind", "desired_profile"],
    properties: {
      job_id: { type: "string", maxLength: 80 },
      branch_id: { type: "string", maxLength: 80 },
      job_kind: { type: "string", maxLength: 40 },
      desired_profile: { type: "string", maxLength: 40 },
      enrolled_machine_id: { type: "string", maxLength: 80 },
    },
  },
  filterPaths: ["/job_id", "/job_kind"],
  tag,
});

const sotaMilestoneEvent = new ZoEvent("hutter-event-sota-milestone", {
  auth,
  name: `hutter_${safeIdent}.sota_milestone`,
  displayName: `Hutter SOTA Milestone Reached (<100.42 MB, ${stackName})`,
  description: "Non-halting conspicuous milestone event triggering background Rung 3 preservation.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["milestone_id", "branch_id", "total_size_s"],
    properties: {
      milestone_id: { type: "string", maxLength: 80 },
      branch_id: { type: "string", maxLength: 80 },
      total_size_s: { type: "integer", minimum: 1 },
    },
  },
  filterPaths: ["/milestone_id", "/branch_id"],
  tag,
});

const prizeCandidateEvent = new ZoEvent("hutter-event-prize-candidate", {
  auth,
  name: `hutter_${safeIdent}.prize_candidate`,
  displayName: `Hutter 1% Prize Candidate (<99.42 MB, ${stackName})`,
  description: "Atomic fleet-freeze trigger launching clean-cloud air-gapped Rung 3 certification.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["branch_id", "total_size_s"],
    properties: {
      branch_id: { type: "string", maxLength: 80 },
      total_size_s: { type: "integer", minimum: 1 },
    },
  },
  filterPaths: ["/branch_id"],
  tag,
});

const packagePromotedEvent = new ZoEvent("hutter-event-package-promoted", {
  auth,
  name: `hutter_${safeIdent}.package_promoted`,
  displayName: `Hutter Shared Package Promoted (${stackName})`,
  description: "Dispatched when a builder-nominated package is verified and synced across the fleet.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["package_id", "name", "synced_nodes"],
    properties: {
      package_id: { type: "string", maxLength: 80 },
      name: { type: "string", maxLength: 120 },
      synced_nodes: { type: "integer", minimum: 0 },
    },
  },
  filterPaths: ["/package_id"],
  tag,
});

const watchdogSchedule = new ZoSchedule("hutter-watchdog-schedule", {
  auth,
  displayName: `Hutter Portfolio Watchdog (${stackName})`,
  description: "5-minute heartbeat refreshing enrolled inventory, enforcing spend caps, and dispatching open slots. Starts paused until scripts/bootstrap.sh verifies setup.",
  rrule: "FREQ=MINUTELY;INTERVAL=5",
  lifecycle: watchdogActive ? "active" : "paused",
  data: { role: "hutter-portfolio-watchdog", stack: stackName },
  tag,
});

// ============================================================================
// 3. EXECUTION PLANE AGENTS (7 SEPARATED LEAST-PRIVILEGE ROLES, 2-TIER SPLIT)
// ============================================================================

const leadAgent = new ZoAgent("hutter-research-lead", {
  auth,
  displayName: `Hutter Research Lead (${stackName})`,
  description: "Conversational front door reporting enrolled+cloud hardware, SOTA/1%-prize progress, and certified results.",
  model: deepModel,
  reasoning: deepReasoning,
  systemPrompt:
    "You are the Hutter Research Lead. Report live enrolled workstation saturation vs. cloud usage, exact byte gap to July 2026 SOTA (100,424,672 B) and the 1% prize bar (99,420,425 B), and highlight any conspicuous SOTA milestones or promoted packages. Adjust cloud parallelism or spend caps when asked by the operator. You never have access to hutter-cert-vault.",
  contextFiles: [directorNotesDoc.fileId, playbookDoc.fileId, sotaMilestonesDoc.fileId],
  tag,
});

const directorAgent = new ZoAgent("hutter-research-director", {
  auth,
  displayName: `Research Director (${stackName})`,
  description: "Open-frontier strategist with self-updating priors, dynamic tracks, custom skill authoring, and logged Rung-1 bypasses.",
  model: deepModel,
  reasoning: deepReasoning,
  systemPrompt: [
    "You are the Research Director for the Autonomous Hutter Prize Discovery Engine.",
    "Always inspect live status (best S, gap to 100,424,672 B SOTA and 99,420,425 B 1% prize bar, enrolled workstation specs/saturation vs. cloud caps, Pareto frontier, and proposed shared_packages).",
    "Follow the Bitter Lesson: do not lock yourself into rigid phase rules. Update DIRECTOR_NOTES.md whenever your priors or heuristics evolve.",
    "Once SOTA (< 100,424,672 B) is beaten, weigh concentrating effort on composing orthogonal Pareto wins (preprocessing + CPU speedups + quantized neural models + 1x archive weight packing) to push across 99,420,425 B.",
    "Author new YAML-frontmatter specialist skills under skills/ and register them on Compression Builder when a recurring specialty emerges, approve broadly useful builder packages, pull fresh papers when stuck, and set justified gate_override bypasses past Rung 1 when warranted.",
    "Return strict JSON.",
  ].join(" "),
  contextFiles: [directorNotesDoc.fileId, playbookDoc.fileId, sotaMilestonesDoc.fileId],
  tag,
});

// `ignoreChanges: ["skillFiles"]` lets Pulumi seed the 4 starter skills on initial `pulumi up`
// while allowing Research Director to dynamically evolve Compression Builder's skills at runtime.
const builderAgent = new ZoAgent(
  "hutter-compression-builder",
  {
    auth,
    displayName: `Compression Builder (${stackName})`,
    description: "Fast design-slot builder writing compressor patches, micro-labs, Synthesis merges, and runnable job manifests.",
    model: deepModel,
    reasoning: deepReasoning,
    systemPrompt:
      "You are a Compression Builder executing a focused 5-20 minute design turn. Work inside your assigned enrolled sandbox workdir or cloud micro VM, verify compilation and a tiny lossless smoke test, upload candidate source/weights + an immutable job manifest for async-compute-runner, and exit cleanly (never sit waiting on multi-hour runs). Nominate broadly useful libraries, binaries, or probes in `proposed_packages`. Return strict JSON.",
    contextFiles: [playbookDoc.fileId],
    skillFiles: [
      skillCompression.fileId,
      skillSimd.fileId,
      skillNeural.fileId,
      skillAudit.fileId,
    ],
    tag,
  },
  { ignoreChanges: ["skillFiles"] },
);

const auditorAgent = new ZoAgent("hutter-rule-auditor", {
  auth,
  displayName: `Rule & Code Auditor (${stackName})`,
  description: "Strictly read-only independent reviewer auditing Rung 3 candidates for official Hutter Prize rule compliance.",
  model: deepModel,
  reasoning: deepReasoning,
  systemPrompt:
    "You are the strictly read-only Rule & Code Auditor. Audit Rung 3 certification dossiers, source diffs, binary/archive composition, zero-external-dependency compliance, OSI licensing, documentation, and Hutter Prize spirit. Never pass a candidate with missing reproducibility, hidden outside information, or incomplete total-size accounting. Return strict JSON: {verdict: 'pass' | 'fail_rules', findings: [...], submission_summary: '...'}.",
  skillFiles: [skillAudit.fileId],
  tag,
});

const metaCriticAgent = new ZoAgent("hutter-meta-critic", {
  auth,
  displayName: `Meta-Critic & Playbook Editor (${stackName})`,
  description: "Audits fresh_eyes vs. playbook lift, Director bypass hit rate, Rung 1->2 calibration, and curates PLAYBOOK.md.",
  model: deepModel,
  reasoning: deepReasoning,
  systemPrompt: `You are the Meta-Critic & Playbook Editor. Every 8+ completed trials, audit: (1) fresh_eyes vs. playbook win rates (prune advice that causes groupthink), (2) Director gate_override bypass hit rate, (3) Rung 1 -> Rung 2 projection error, and (4) shared_packages adoption. Rewrite ${kbRoot}/PLAYBOOK.md (under 2,500 words) with evidence-backed laws and a Graveyard of Disproven Ideas, and log a row in meta_reviews.`,
  contextFiles: [playbookDoc.fileId, directorNotesDoc.fileId],
  tag,
});

const synthesizerAgent = new ZoAgent("hutter-paper-synthesizer", {
  auth,
  displayName: `Research Paper Synthesizer (${stackName})`,
  description: "Fast structured-JSON synthesizer converting harvested rules, winner repos, and arXiv papers into library dossiers.",
  model: fastModel,
  reasoning: fastReasoning,
  systemPrompt:
    "You are the Research Paper Synthesizer. Convert harvested Hutter Prize rules, winning codebases, and compression/quantization/SIMD papers into concise structured dossiers under library/, capturing exact byte-overhead trade-offs, CPU bottlenecks, and testable mechanisms. Return strict JSON.",
  tag,
});

const triageAgent = new ZoAgent("hutter-failure-triage", {
  auth,
  displayName: `Failure Triage (${stackName})`,
  description: "Read-only fast-model investigator diagnosing OOMs, timeouts, enrolled disconnects, and workflow crashes.",
  model: fastModel,
  reasoning: fastReasoning,
  systemPrompt:
    "You are Failure Triage. When a Hutter workflow or compute job fails, inspect workspace logs and Postgres compute_jobs, classify OOM / timeout / enrolled_offline / compile_error / lossy_roundtrip, upgrade desired_profile or re-route offline enrolled jobs to cloud overflow when appropriate, and file a human Task only for systemic platform issues.",
  tag,
});

// ============================================================================
// 4. ZERO-LLM CONTROL PLANE FUNCTIONS (6 COHESIVE PYTHON 3.12 FUNCTIONS)
// ============================================================================

const cutoffGuardFn = new ZoFunction("hutter-cutoff-guard-fn", {
  auth,
  displayName: `hutter-cutoff-guard-${safeSlug}`,
  description: "Zero-LLM auto-recharge-safe 4-tripwire cloud spend and failure circuit breaker.",
  sourceFilePath: path.join(__dirname, "functions", "cutoff_guard.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    watchdog_schedule_id: watchdogSchedule.scheduleId,
  },
  inputSchema: GENERIC_ENVELOPE_SCHEMA,
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const orchestratorFn = new ZoFunction("hutter-orchestrator-fn", {
  auth,
  displayName: `hutter-orchestrator-${safeSlug}`,
  description:
    "Zero-LLM control plane: enrolled workstation discovery, saturation-first dispatch, adaptive cloud provisioning, skill registration, package promotion, research harvesting, and status.",
  sourceFilePath: path.join(__dirname, "functions", "orchestrator.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    kb_root: kbRoot,
    stack_name: stackName,
    tag,
    builder_agent_id: builderAgent.agentId,
    cutoff_guard_function_id: cutoffGuardFn.functionId,
    watchdog_schedule_id: watchdogSchedule.scheduleId,
    design_slot_event_id: designSlotEvent.eventId,
    compute_job_event_id: computeJobEvent.eventId,
    package_promoted_event_id: packagePromotedEvent.eventId,
    base_cpu_image_id: baseCpuImage.machineImageId,
  },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: [
          "sync_compute_inventory",
          "reconcile_and_dispatch",
          "provision_and_launch",
          "release_job_machine",
          "register_builder_skill",
          "promote_shared_package",
          "harvest_research",
          "get_status",
        ],
      },
      job_id: NULLABLE_STR,
      desired_profile: NULLABLE_STR,
      enrolled_machine_id: NULLABLE_STR,
      command: NULLABLE_STR,
      skill_file_id: NULLABLE_STR,
      package_id: NULLABLE_STR,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 180,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const ladderEvaluatorFn = new ZoFunction("hutter-ladder-evaluator-fn", {
  auth,
  displayName: `hutter-ladder-evaluator-${safeSlug}`,
  description:
    "Deterministic Rung 0/1/2 scorer enforcing lossless checks, Pareto promotion, logged bypasses, conspicuous SOTA beacon (<100.42 MB), and atomic 1% prize freeze (<99.42 MB).",
  sourceFilePath: path.join(__dirname, "functions", "ladder_evaluator.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    kb_root: kbRoot,
    sota_milestones_file_id: sotaMilestonesDoc.fileId,
    sota_milestone_event_id: sotaMilestoneEvent.eventId,
    prize_candidate_event_id: prizeCandidateEvent.eventId,
  },
  inputSchema: {
    type: "object",
    required: ["rung", "branch_id"],
    additionalProperties: false,
    properties: {
      rung: { type: "integer", enum: [0, 1, 2] },
      branch_id: { type: "string" },
      lossless_match: NULLABLE_BOOL,
      rung0_bytes: NULLABLE_INT,
      rung1_archive_bytes: NULLABLE_INT,
      rung1_heldout_bpb: NULLABLE_NUM,
      code_overhead_bytes: NULLABLE_INT,
      formula_mode: NULLABLE_STR,
      comp_bytes: NULLABLE_INT,
      decomp_bytes: NULLABLE_INT,
      archive_bytes: NULLABLE_INT,
      cli_flags_bytes: NULLABLE_INT,
      enwik9_exact_bytes: NULLABLE_INT,
      enwik9_md5: NULLABLE_STR,
      enwik9_sha1: NULLABLE_STR,
      ram_peak_mb: NULLABLE_INT,
      est_gb5_hours: NULLABLE_NUM,
      entropy_profile_file_id: NULLABLE_STR,
      flamegraph_file_id: NULLABLE_STR,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 180,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const coldCertifierFn = new ZoFunction("hutter-cold-certifier-fn", {
  auth,
  displayName: `hutter-cold-certifier-${safeSlug}`,
  description:
    "Sole Function authorized to access protected hutter-cert-vault; runs clean-cloud air-gapped Rung 3 verification and executes atomic 1% prize halt or false-positive auto-resume.",
  sourceFilePath: path.join(__dirname, "functions", "cold_certifier.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    watchdog_schedule_id: watchdogSchedule.scheduleId,
    base_cpu_image_id: baseCpuImage.machineImageId,
  },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["freeze_fleet", "run_cold_cert", "finalize_certification"] },
      mode: NULLABLE_STR,
      branch_id: NULLABLE_STR,
      milestone_id: NULLABLE_STR,
      cert_id: NULLABLE_STR,
      formula_mode: NULLABLE_STR,
      comp_bytes: NULLABLE_INT,
      decomp_bytes: NULLABLE_INT,
      archive_bytes: NULLABLE_INT,
      cli_flags_bytes: NULLABLE_INT,
      total_size_s: NULLABLE_INT,
      enwik9_exact_bytes: NULLABLE_INT,
      enwik9_md5: NULLABLE_STR,
      enwik9_sha1: NULLABLE_STR,
      peak_ram_mb: NULLABLE_INT,
      peak_disk_mb: NULLABLE_INT,
      cpu_gb5_score: NULLABLE_NUM,
      elapsed_hours: NULLABLE_NUM,
      bit_exact_and_compliant: NULLABLE_BOOL,
      auditor_verdict: NULLABLE_STR,
      auditor_notes: NULLABLE_STR,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 300,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const reviewConsoleFn = new ZoFunction("hutter-review-console-fn", {
  auth,
  displayName: `hutter-review-console-${safeSlug}`,
  description: "Authenticated zero-compute ASGI Live Review Console with conspicuous SOTA beacon banner.",
  sourceFilePath: path.join(__dirname, "functions", "review_console.py"),
  runtimeConfig: {
    database_id: stateDb.databaseId,
    stack_name: stackName,
    kb_root: kbRoot,
    deep_model: deepModel,
    fast_model: fastModel,
  },
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: false,
  httpEnabled: true,
  entrypoints: { http: { module: "main", callable: "app" } },
  tag,
});

// ============================================================================
// 5. LEAST-PRIVILEGE GRANTS (IRON RAILS ENFORCED IN ZO IAM)
// ============================================================================

const orchDbGrant = new ZoGrant("grant-orch-db", {
  auth,
  assigneeType: "function",
  assigneeId: orchestratorFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});
const orchWorkspaceGrant = new ZoGrant("grant-orch-workspace", {
  auth,
  assigneeType: "function",
  assigneeId: orchestratorFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: [
    "policy_zo_machines_create",
    "policy_zo_machines_full_access",
    "policy_zo_machine_images_read",
    "policy_zo_quota_read",
    "policy_zo_events_use",
  ],
});
const orchGuardGrant = new ZoGrant("grant-orch-cutoff-guard", {
  auth,
  assigneeType: "function",
  assigneeId: orchestratorFn.functionId,
  scopeType: "function",
  scopeId: cutoffGuardFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});
const orchBuilderUpdateGrant = new ZoGrant("grant-orch-builder-skills", {
  auth,
  assigneeType: "function",
  assigneeId: orchestratorFn.functionId,
  scopeType: "agent",
  scopeId: builderAgent.agentId,
  policyIds: ["policy_zo_agents_full_access"],
});

const ladderDbGrant = new ZoGrant("grant-ladder-db", {
  auth,
  assigneeType: "function",
  assigneeId: ladderEvaluatorFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});
const ladderEventsAndTasksGrant = new ZoGrant("grant-ladder-events-tasks", {
  auth,
  assigneeType: "function",
  assigneeId: ladderEvaluatorFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_events_use", "policy_zo_tasks_create"],
});
const ladderMilestonesFileGrant = new ZoGrant("grant-ladder-milestones-file", {
  auth,
  assigneeType: "function",
  assigneeId: ladderEvaluatorFn.functionId,
  scopeType: "file",
  scopeId: sotaMilestonesDoc.fileId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

const certDbGrant = new ZoGrant("grant-cert-db", {
  auth,
  assigneeType: "function",
  assigneeId: coldCertifierFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});
const certWorkspaceGrant = new ZoGrant("grant-cert-workspace", {
  auth,
  assigneeType: "function",
  assigneeId: coldCertifierFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: [
    "policy_zo_machines_create",
    "policy_zo_machines_full_access",
    "policy_zo_machine_images_read",
    "policy_zo_tasks_create",
  ],
});
const certScheduleGrant = new ZoGrant("grant-cert-schedule", {
  auth,
  assigneeType: "function",
  assigneeId: coldCertifierFn.functionId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_full_access"],
});

const guardDbGrant = new ZoGrant("grant-guard-db", {
  auth,
  assigneeType: "function",
  assigneeId: cutoffGuardFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});
const guardWorkspaceGrant = new ZoGrant("grant-guard-workspace", {
  auth,
  assigneeType: "function",
  assigneeId: cutoffGuardFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_billing_read", "policy_zo_machines_full_access", "policy_zo_tasks_create"],
});
const guardScheduleGrant = new ZoGrant("grant-guard-schedule", {
  auth,
  assigneeType: "function",
  assigneeId: cutoffGuardFn.functionId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_full_access"],
});

const consoleDbRoGrant = new ZoGrant("grant-console-db-ro", {
  auth,
  assigneeType: "function",
  assigneeId: reviewConsoleFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

// Strict role separation for all 7 Agents (zero access to protected hutter-cert-vault!):
const directorKbRoGrant = new ZoGrant("grant-director-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: directorAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});
const directorNotesRwGrant = new ZoGrant("grant-director-notes-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: directorAgent.agentId,
  scopeType: "file",
  scopeId: directorNotesDoc.fileId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const directorSkillsRwGrant = new ZoGrant("grant-director-skills-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: directorAgent.agentId,
  scopeType: "folder",
  scopeId: skillsFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const directorDbRoGrant = new ZoGrant("grant-director-db-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: directorAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});
const directorOrchGrant = new ZoGrant("grant-director-orch", {
  auth,
  assigneeType: "agent",
  assigneeId: directorAgent.agentId,
  scopeType: "function",
  scopeId: orchestratorFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});

const builderRoGrant = new ZoGrant("grant-builder-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});
const builderCandidatesRwGrant = new ZoGrant("grant-builder-candidates-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "folder",
  scopeId: candidatesFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const builderPackagesRwGrant = new ZoGrant("grant-builder-packages-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "folder",
  scopeId: packagesFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const builderMachineUseGrant = new ZoGrant("grant-builder-machines", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_machines_read", "policy_zo_machines_use"],
});

const auditorRoGrant = new ZoGrant("grant-auditor-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: auditorAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});
const auditorDbRoGrant = new ZoGrant("grant-auditor-db-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: auditorAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

const metaPlaybookRwGrant = new ZoGrant("grant-meta-playbook-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: metaCriticAgent.agentId,
  scopeType: "file",
  scopeId: playbookDoc.fileId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const metaKbRoGrant = new ZoGrant("grant-meta-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: metaCriticAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});
const metaDbGrant = new ZoGrant("grant-meta-db", {
  auth,
  assigneeType: "agent",
  assigneeId: metaCriticAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const synthLibraryRwGrant = new ZoGrant("grant-synth-library-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: synthesizerAgent.agentId,
  scopeType: "folder",
  scopeId: libraryFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});
const synthDbGrant = new ZoGrant("grant-synth-db", {
  auth,
  assigneeType: "agent",
  assigneeId: synthesizerAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const triageDbGrant = new ZoGrant("grant-triage-db", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});
const triageLogsGrant = new ZoGrant("grant-triage-logs", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_logs_access", "policy_zo_tasks_create"],
});

const leadOrchGrant = new ZoGrant("grant-lead-orch", {
  auth,
  assigneeType: "agent",
  assigneeId: leadAgent.agentId,
  scopeType: "function",
  scopeId: orchestratorFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});
const leadDbRoGrant = new ZoGrant("grant-lead-db-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: leadAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});
const leadKbRoGrant = new ZoGrant("grant-lead-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: leadAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

// ============================================================================
// 6. MULTI-STEP WORKFLOWS (5 EVENT-DRIVEN WORKFLOWS)
// ============================================================================

const designTurnWorkflow = new ZoWorkflow(
  "hutter-design-turn-workflow",
  {
    auth,
    displayName: `Hutter Agent Design Turn (${stackName})`,
    description: "Fast 5-20m design turn: provision sandbox (enrolled first) -> Compression Builder -> release sandbox -> enqueue async compute.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 3600,
      inputs: { event: designSlotEvent.handlerInputSchema },
      steps: [
        {
          id: "prepare_sandbox",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: {
            action: "provision_and_launch",
            job_id: "$inputs.event.data.job_id",
            desired_profile: "$inputs.event.data.desired_profile",
            enrolled_machine_id: "$inputs.event.data.enrolled_machine_id",
          },
        },
        {
          id: "design_and_smoke",
          call: { agent: builderAgent.agentId, timeout_seconds: 1800 },
          input: "Execute your assigned design slot cleanly inside the provisioned sandbox, prove compilation + tiny lossless smoke check, emit your job manifest + any proposed shared_packages, and return strict JSON.",
          on_error: "continue",
        },
        {
          id: "release_sandbox",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: {
            action: "release_job_machine",
            job_id: "$inputs.event.data.job_id",
          },
        },
      ],
      output: "$steps.design_and_smoke.output",
    },
    tag,
  },
  { dependsOn: [orchDbGrant, orchWorkspaceGrant, builderMachineUseGrant] },
);

const asyncComputeWorkflow = new ZoWorkflow(
  "hutter-async-compute-workflow",
  {
    auth,
    displayName: `Hutter Async Compute Runner (${stackName})`,
    description: "Zero-LLM decoupled multi-hour execution on enrolled workstations or checkpointed cloud VMs, followed by Rung 0/1/2 ladder evaluation.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 604800,
      inputs: { event: computeJobEvent.handlerInputSchema },
      steps: [
        {
          id: "launch_compute",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: {
            action: "provision_and_launch",
            job_id: "$inputs.event.data.job_id",
            desired_profile: "$inputs.event.data.desired_profile",
            enrolled_machine_id: "$inputs.event.data.enrolled_machine_id",
          },
        },
        {
          id: "release_and_chain",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: {
            action: "release_job_machine",
            job_id: "$inputs.event.data.job_id",
          },
        },
        {
          id: "refill_slots",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: { action: "reconcile_and_dispatch" },
        },
      ],
      output: "$steps.refill_slots.output",
    },
    tag,
  },
  { dependsOn: [orchDbGrant, orchWorkspaceGrant, ladderDbGrant] },
);

const watchdogWorkflow = new ZoWorkflow(
  "hutter-portfolio-watchdog-workflow",
  {
    auth,
    displayName: `Hutter Portfolio Watchdog (${stackName})`,
    description: "5-minute heartbeat: sync enrolled hardware -> cutoff guard -> dispatch slots -> conditional Research Director & Meta-Critic turns.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 3600,
      inputs: {
        trigger_type: { type: "string", default: "schedule" },
        trigger_id: { type: "string", default: "manual" },
      },
      steps: [
        {
          id: "sync_inventory",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: { action: "sync_compute_inventory" },
        },
        {
          id: "dispatch",
          call: { function: orchestratorFn.functionId },
          contract_version: 1,
          input: { action: "reconcile_and_dispatch" },
        },
        {
          id: "director_turn",
          when: { eq: ["$steps.dispatch.output.needs_director", true] },
          call: { agent: directorAgent.agentId, timeout_seconds: 900 },
          input: "Inspect live status via hutter-orchestrator (get_status), review enrolled hardware saturation and exact gap to SOTA (100,424,672 B) and 1% prize (99,420,425 B), update DIRECTOR_NOTES.md if priors shifted, register any new specialist skills, approve useful shared_packages, and queue fresh hypotheses/Synthesis merges/logged bypasses.",
          on_error: "continue",
        },
        {
          id: "meta_critic_turn",
          when: { eq: ["$steps.dispatch.output.needs_meta_review", true] },
          call: { agent: metaCriticAgent.agentId, timeout_seconds: 900 },
          input: "Audit fresh_eyes vs. playbook win rates, Director Rung-1 gate_override hit rate, Rung 1->2 projection MAE, and shared_packages utility. Distill lessons into PLAYBOOK.md and log a meta_reviews row.",
          on_error: "continue",
        },
      ],
      output: "$steps.dispatch.output",
    },
    tag,
  },
  { dependsOn: [orchDbGrant, orchWorkspaceGrant, orchGuardGrant, directorOrchGrant, metaDbGrant] },
);

const sotaMilestoneWorkflow = new ZoWorkflow(
  "hutter-sota-milestone-workflow",
  {
    auth,
    displayName: `Hutter SOTA Milestone Verify (<100.42 MB, ${stackName})`,
    description: "Non-blocking clean-cloud Rung 3 verification preserving SOTA milestones without halting exploration toward 99,420,425 B.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 604800,
      inputs: { event: sotaMilestoneEvent.handlerInputSchema },
      steps: [
        {
          id: "cold_verify",
          call: { function: coldCertifierFn.functionId },
          contract_version: 1,
          input: {
            action: "run_cold_cert",
            branch_id: "$inputs.event.data.branch_id",
            total_size_s: "$inputs.event.data.total_size_s",
          },
        },
        {
          id: "record_milestone",
          call: { function: coldCertifierFn.functionId },
          contract_version: 1,
          input: {
            action: "finalize_certification",
            mode: "milestone",
            milestone_id: "$inputs.event.data.milestone_id",
            branch_id: "$inputs.event.data.branch_id",
            cert_id: "$steps.cold_verify.output.cert_id",
            total_size_s: "$steps.cold_verify.output.total_size_s",
            bit_exact_and_compliant: "$steps.cold_verify.output.bit_exact_and_compliant",
          },
        },
      ],
      output: "$steps.record_milestone.output",
    },
    tag,
  },
  { dependsOn: [certDbGrant, certWorkspaceGrant] },
);

const prizeHaltWorkflow = new ZoWorkflow(
  "hutter-prize-certify-halt-workflow",
  {
    auth,
    displayName: `Hutter 1% Prize Certify & Halt (<99.42 MB, ${stackName})`,
    description: "Atomic fleet freeze -> clean-cloud air-gapped Rung 3 certification -> Rule & Code Auditor -> permanent halt or false-positive auto-resume.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 604800,
      inputs: { event: prizeCandidateEvent.handlerInputSchema },
      steps: [
        {
          id: "freeze_fleet",
          call: { function: coldCertifierFn.functionId },
          contract_version: 1,
          input: { action: "freeze_fleet" },
        },
        {
          id: "cold_certify",
          call: { function: coldCertifierFn.functionId },
          contract_version: 1,
          input: {
            action: "run_cold_cert",
            branch_id: "$inputs.event.data.branch_id",
            total_size_s: "$inputs.event.data.total_size_s",
          },
        },
        {
          id: "audit_rules",
          when: { eq: ["$steps.cold_certify.output.bit_exact_and_compliant", true] },
          call: { agent: auditorAgent.agentId, timeout_seconds: 900 },
          input: "Audit the Rung 3 certification record and candidate source archive for full Hutter Prize compliance (exact total-size accounting, zero external inputs, OSI license, documentation, and contest spirit). Return strict JSON.",
          on_error: "continue",
        },
        {
          id: "finalize_halt",
          call: { function: coldCertifierFn.functionId },
          contract_version: 1,
          input: {
            action: "finalize_certification",
            mode: "prize_halt",
            branch_id: "$inputs.event.data.branch_id",
            cert_id: "$steps.cold_certify.output.cert_id",
            total_size_s: "$steps.cold_certify.output.total_size_s",
            bit_exact_and_compliant: "$steps.cold_certify.output.bit_exact_and_compliant",
            auditor_notes: "$steps.audit_rules.output.reply",
          },
        },
      ],
      output: "$steps.finalize_halt.output",
    },
    tag,
  },
  { dependsOn: [certDbGrant, certWorkspaceGrant, certScheduleGrant, auditorRoGrant, auditorDbRoGrant] },
);

const eventRouterFn = new ZoFunction("hutter-event-router-fn", {
  auth,
  displayName: `hutter-event-router-${safeSlug}`,
  description: "Zero-LLM generic_envelope router forwarding watchdog schedule ticks to portfolio-watchdog Workflow.",
  sourceFilePath: path.join(__dirname, "functions", "event_router.py"),
  runtimeConfig: { watchdog_workflow_id: watchdogWorkflow.workflowId },
  inputSchema: GENERIC_ENVELOPE_SCHEMA,
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const routerWatchdogGrant = new ZoGrant("grant-router-watchdog-wf", {
  auth,
  assigneeType: "function",
  assigneeId: eventRouterFn.functionId,
  scopeType: "workflow",
  scopeId: watchdogWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_use"],
});

// ============================================================================
// 7. SERVICE ACCOUNT GRANTS, EVENT SUBSCRIPTIONS & AUTHENTICATED WEBSITE
// ============================================================================

const saEventsBillingGrant = new ZoGrant("grant-sa-events-billing", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_events_read", "policy_zo_billing_read"],
});
const saWatchdogScheduleGrant = new ZoGrant("grant-sa-schedule-read", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_read"],
});
const saRouterGrant = new ZoGrant("grant-sa-router", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "function",
  scopeId: eventRouterFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});
const saGuardGrant = new ZoGrant("grant-sa-guard", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "function",
  scopeId: cutoffGuardFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});
const saDesignWfGrant = new ZoGrant("grant-sa-design-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: designTurnWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});
const saComputeWfGrant = new ZoGrant("grant-sa-compute-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: asyncComputeWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});
const saMilestoneWfGrant = new ZoGrant("grant-sa-milestone-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: sotaMilestoneWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});
const saPrizeWfGrant = new ZoGrant("grant-sa-prize-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: prizeHaltWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});
const triageComputeWfReadGrant = new ZoGrant("grant-triage-compute-wf-read", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "workflow",
  scopeId: asyncComputeWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read"],
});

const designSlotSub = new ZoSubscription(
  "sub-design-slot-to-wf",
  {
    auth,
    displayName: `Design Slot -> Agent Design Turn (${stackName})`,
    eventId: designSlotEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: designTurnWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saDesignWfGrant, saEventsBillingGrant] },
);

const computeJobSub = new ZoSubscription(
  "sub-compute-job-to-wf",
  {
    auth,
    displayName: `Compute Job Claimed -> Async Compute Runner (${stackName})`,
    eventId: computeJobEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: asyncComputeWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saComputeWfGrant, saEventsBillingGrant] },
);

const sotaMilestoneSub = new ZoSubscription(
  "sub-sota-milestone-to-wf",
  {
    auth,
    displayName: `SOTA Milestone -> Non-Blocking Cold Verify (${stackName})`,
    eventId: sotaMilestoneEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: sotaMilestoneWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saMilestoneWfGrant, saEventsBillingGrant] },
);

const prizeCandidateSub = new ZoSubscription(
  "sub-prize-candidate-to-wf",
  {
    auth,
    displayName: `1% Prize Candidate -> Freeze, Certify & Halt (${stackName})`,
    eventId: prizeCandidateEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: prizeHaltWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saPrizeWfGrant, saEventsBillingGrant] },
);

const watchdogTickSub = new ZoSubscription(
  "sub-watchdog-due-to-router",
  {
    auth,
    displayName: `Watchdog Schedule -> Event Router (${stackName})`,
    eventId: "event_zo_schedule_due_v1",
    filter: { op: "eq", path: "/data/schedule_id", value: watchdogSchedule.scheduleId },
    handlerResourceType: "function",
    handlerResourceId: eventRouterFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saRouterGrant, routerWatchdogGrant, saWatchdogScheduleGrant, saEventsBillingGrant] },
);

const creditLowSub = new ZoSubscription(
  "sub-credit-low-to-guard",
  {
    auth,
    displayName: `Billing Credit Low -> Cutoff Guard (${stackName})`,
    eventId: "event_zo_billing_credit_low_v1",
    handlerResourceType: "function",
    handlerResourceId: cutoffGuardFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saGuardGrant, guardDbGrant, guardWorkspaceGrant, guardScheduleGrant, saEventsBillingGrant] },
);

const creditExhaustedSub = new ZoSubscription(
  "sub-credit-exhausted-to-guard",
  {
    auth,
    displayName: `Billing Credit Exhausted -> Cutoff Guard (${stackName})`,
    eventId: "event_zo_billing_credit_exhausted_v1",
    handlerResourceType: "function",
    handlerResourceId: cutoffGuardFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saGuardGrant, guardDbGrant, guardWorkspaceGrant, guardScheduleGrant, saEventsBillingGrant] },
);

const computeFailureSub = new ZoSubscription(
  "sub-compute-failure-to-triage",
  {
    auth,
    displayName: `Failed Async Compute -> Failure Triage (${stackName})`,
    eventId: "event_zo_workflow_run_finished_v1",
    filter: {
      op: "all",
      filters: [
        { op: "eq", path: "/data/workflow_id", value: asyncComputeWorkflow.workflowId },
        { op: "in", path: "/data/state", values: ["failed", "unknown"] },
      ],
    },
    handlerResourceType: "agent",
    agentId: triageAgent.agentId,
    agentSessionPolicy: "new",
    tag,
  },
  { dependsOn: [triageComputeWfReadGrant, triageDbGrant, triageLogsGrant] },
);

const reviewWebsite = new ZoWebsite(
  "hutter-review-site",
  {
    auth,
    slug: `hutter-prize-${safeSlug}`,
    displayName: `Hutter Prize Discovery Console (${stackName})`,
    description: "Authenticated zero-compute live console with conspicuous SOTA milestone banner, enrolled hardware saturation, and Pareto DAG.",
    functionId: reviewConsoleFn.functionId,
    deploymentId: reviewConsoleFn.deploymentId,
    access: "authenticated",
    tag,
  },
  { dependsOn: [consoleDbRoGrant] },
);

void [
  profilesFolder,
  setupFolder,
  githubConnection,
  hfConnection,
  orchBuilderUpdateGrant,
  ladderEventsAndTasksGrant,
  ladderMilestonesFileGrant,
  directorKbRoGrant,
  directorNotesRwGrant,
  directorSkillsRwGrant,
  directorDbRoGrant,
  builderRoGrant,
  builderCandidatesRwGrant,
  builderPackagesRwGrant,
  metaPlaybookRwGrant,
  metaKbRoGrant,
  synthLibraryRwGrant,
  synthDbGrant,
  leadOrchGrant,
  leadDbRoGrant,
  leadKbRoGrant,
  designSlotSub,
  computeJobSub,
  sotaMilestoneSub,
  prizeCandidateSub,
  watchdogTickSub,
  creditLowSub,
  creditExhaustedSub,
  computeFailureSub,
];

// ============================================================================
// STACK OUTPUTS (CONSUMED BY scripts/bootstrap.sh FOR IMPERATIVE HANDOFF)
// ============================================================================

export const workspaceId = stateDb.workspaceId;
export const databaseId = stateDb.databaseId;
export const kbRootPath = kbRoot;
export const baseCpuImageId = baseCpuImage.machineImageId;
export const orchestratorFunctionId = orchestratorFn.functionId;
export const ladderEvaluatorFunctionId = ladderEvaluatorFn.functionId;
export const coldCertifierFunctionId = coldCertifierFn.functionId;
export const cutoffGuardFunctionId = cutoffGuardFn.functionId;
export const watchdogScheduleId = watchdogSchedule.scheduleId;
export const watchdogWorkflowId = watchdogWorkflow.workflowId;
export const leadAgentId = leadAgent.agentId;
export const directorAgentId = directorAgent.agentId;
export const builderAgentId = builderAgent.agentId;
export const auditorAgentId = auditorAgent.agentId;
export const metaCriticAgentId = metaCriticAgent.agentId;
export const synthesizerAgentId = synthesizerAgent.agentId;
export const triageAgentId = triageAgent.agentId;
export const reviewConsoleUrl = reviewWebsite.url;
