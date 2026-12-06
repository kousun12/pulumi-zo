# `pulumi-zo` (`@zo/pulumi`)

**Deploy, diff, and maintain entire multi-agent systems on [Zo](https://zo.computer) as ordinary TypeScript code.**

Most multi-agent setups start out fragile: prompts pasted into dashboards, permissions clicked together by hand, and glue scripts nobody dares touch or recreate. `pulumi-zo` wraps Zo's cloud primitives—databases, shared knowledge docs, agents, functions, workflows, events, schedules, permissions, machines, and live websites—in a Pulumi provider so an entire autonomous system lives in Git just like normal production software.

With one declarative file, you can spin up an identical copy of an AI system in a fresh workspace, preview the exact diff before changing a prompt or permission, catch and heal manual out-of-band edits with `pulumi refresh`, and tear the whole stack down cleanly when you're done.

---

## A Quick Taste

Write your stack once in TypeScript (wires a Postgres database, a living Knowledge runbook, an Agent, a Workflow, and a live Website):

```ts
import { ZoAgent, ZoDatabase, ZoKnowledgeFile, ZoWebsite, ZoWorkflow, defaultAuth } from "@zo/pulumi";

const auth = defaultAuth("zo");

const db = new ZoDatabase("triage-db", { auth, displayName: "Triage DB", schemaSql });
const runbook = new ZoKnowledgeFile("runbook", {
  auth, parentPath: "/workspace/Ops", fileName: "RUNBOOK.md", content: runbookText,
});
const analyst = new ZoAgent("triage-analyst", {
  auth, displayName: "Incident Triage Analyst",
  model: "zo:openai/gpt-6-luna", contextFiles: [runbook.fileId],
  systemPrompt: "Diagnose incoming alerts using RUNBOOK.md and return root cause + 3 next steps.",
});
const pipeline = new ZoWorkflow("triage-pipeline", {
  auth, displayName: "Triage Pipeline", autoGrantStepTargets: true, definition: pipelineSteps,
});
const consoleSite = new ZoWebsite("triage-console", {
  auth, slug: "triage-console", displayName: "Incident Console",
  functionId: consoleFn.functionId, deploymentId: consoleFn.deploymentId,
});

export const url = consoleSite.url;
```

Run `pulumi up` and watch real Zo infrastructure come online in dependency order:

```text
$ pulumi up --yes

 +  zo:Database       triage-db            created (12s)
 +  zo:KnowledgeFile  runbook              created (4s)
 +  zo:Agent          triage-analyst       created (9s)
 +  zo:Function       triage-store-fn      created (3m10s)
 +  zo:Workflow       triage-pipeline      created (1m28s)
 +  zo:Website        triage-console       created (8s)
    ... 13 supporting grants, events, subscriptions & schedules

Outputs:
    url: "https://triage-console-myworkspace.zo.site/"

Resources:
    + 19 created
```

Change a runbook line or config value later, and Pulumi updates **only what changed** (`~ 2 updated, 17 unchanged`). If someone edits an Agent manually in the UI, `pulumi refresh` spots the drift and `pulumi up` heals it back to your Git repo.

---

## Ready-to-Run Subsystems (`examples/`)

This repository includes eleven complete, standalone blueprints spanning a full multi-department autonomous company, scientific discovery, open-ended problem solving, engineering, personal coding environments, support, data, design, marketing, and internal operations. Each comes with a plain-English walkthrough, a visual flow diagram, and deployable Pulumi code:

| Blueprint | What It Does |
| --- | --- |
| [**The Full Self-Driving Company**](examples/full-self-driving-company/README.md) | Canonical multi-department autonomous company uniting a gated software factory (SHA-256 specs, cold cross-family review, two-hop merge, after-deploy watch), support-to-engineering triage with a PII firewall, verified growth, and Cedar `forbid`-walled finance & fundraising vaults with an Investor Data Room and live `403` authority probes. |
| [**Autonomous Hutter Prize Engine**](examples/hutter-prize-engine/README.md) | Stands up a 95-resource autonomous compression discovery engine (Postgres Pareto DAG, evolving skills & shared packages, enrolled workstation auto-discovery, conspicuous SOTA beacon `<100.42 MB`, and certified 1% prize halt `<99.42 MB`) alongside an explicit boundary guide for what stays imperative. |
| [**Autonomous Goal Solver**](examples/autonomous-goal-solver/README.md) | Points one offline, event-driven loop of planners, right-sized worker machines, cold verifiers, locked decisions, living playbook distillation, failure triage, and automatic spend cutoffs at any open-ended goal until it passes. |
| [**Personal Coder Machine**](examples/personal-coder/README.md) | Uses the reusable `PersonalCoder` component (protected by default) to build a cloneable, serverless dev machine pre-signed into your Claude, Codex, and Antigravity CLIs, save a filesystem snapshot image, and inject scoped GitHub access strictly at the outbound proxy. |
| [**Incident Triage Console**](examples/incident-triage-demo/README.md) | Turns production alerts into runbook-grounded diagnoses in Postgres, shown on a live web console *(end-to-end verified with helper script)*. |
| [**Shared Slack Bridge**](examples/slack-agent-bridge/README.md) | Uses the reusable `SlackAgentBridge` component to give any agent a signed Slack front door and persistent thread memory in 6 lines of code. |
| [**Self-Maintaining Documentation**](examples/self-maintaining-documentation/README.md) | Keeps workspace runbooks and product docs current automatically from daily workspace sweeps and release webhooks—with a read-only PR reader, closed Markdown chapters, clarifying tasks, and an optional authenticated Website. |
| [**Gated Release Pipeline**](examples/gated-release-pipeline/README.md) | Pins human-approved specs, judges PRs cold against the spec, serializes releases behind a halt switch, and watches post-deploy health. |
| [**Support Desk & Learning Loop**](examples/support-triage-and-learning/README.md) | Answers routine customer questions, turns delicate threads into human review tasks with draft replies, and learns from human edits every Monday. |
| [**Governed Analytics Hub**](examples/governed-analytics-hub/README.md) | Pairs human-reviewed metric definitions with daily data checks, a strictly read-only Data Analyst Agent, and a standing KPI dashboard. |
| [**Design & Content Studio**](examples/design-and-content-studio/README.md) | Turns design asks into tracked tasks and live clickable wireframes on a private review gallery, alongside a brand-voice editor grounded in skills. |

---

## Getting Started

**Prerequisites:** Node.js 22+, [Pulumi CLI](https://www.pulumi.com/docs/cli/) (`brew install pulumi`), and an authenticated [Zo CLI](https://zo.computer/docs/guide/cli) profile (`zo login --profile <name>`).

### Run any example locally

All examples are preconfigured (`backend.url: file://../../.pulumi-state` in each `Pulumi.yaml`) to store Pulumi state locally inside this repo's gitignored `.pulumi-state/` folder—no Pulumi Cloud account required, and it won't disturb any existing global `pulumi login`.

```bash
# 1. Install and build once at the repo root
npm install && npm run build

# 2. Pick any example folder (e.g. self-maintaining-documentation, slack-agent-bridge, incident-triage-demo)
cd examples/self-maintaining-documentation

# Optional: skip the local state passphrase prompt
export PULUMI_CONFIG_PASSPHRASE=""

# 3. Point a stack at your Zo CLI profile (recommend using a scratch workspace) and deploy
pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi preview
pulumi up
```

When you're finished exploring an example, run `pulumi destroy` to tear its resources back down, then `cd` into another folder under `examples/` and repeat.

### Use `@zo/pulumi` in your own Pulumi project

Add it directly from GitHub in your project's `package.json`:

```json
{
  "dependencies": {
    "@pulumi/pulumi": "^3.145.0",
    "@zo/pulumi": "github:kousun12/pulumi-zo"
  }
}
```

---

## Going Deeper

- **[Technical Reference (`docs/REFERENCE.md`)](docs/REFERENCE.md)** — Full list of all 19 supported Zo resources (backed by `zo-cloud`), the `PersonalCoder` and `SlackAgentBridge` components, authentication options, and concurrency/lifecycle design notes.
- **License:** [MIT](LICENSE)
