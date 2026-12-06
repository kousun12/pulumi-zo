# Self-Maintaining Documentation

**Keep workspace runbooks and product docs current automatically from daily workspace sweeps and release webhooks—without giving a docs Agent write access to production or letting docs snowball into an unreadable changelog.**

Hand-maintained wikis rot within weeks as PRs ship, schedules pause, and pipelines move. Naive docs bots fail the opposite way: they tack on a summary bullet after every commit until nobody can find what is actually true today.

This blueprint implements Zo's **Self-maintaining documentation** system declaratively in TypeScript. One strictly bounded **Docs Agent** owns a closed Markdown-first manual in Knowledge (`/workspace/Docs-<stack>`) driven by two triggers: a **daily workspace sweep** that reconciles `zo.logs.query` and live configs against `CHECKPOINT.json`, and an **incoming release webhook** that evaluates merged PRs (fetching full diffs through a read-only scoped tool only when needed). Teammates and downstream Agents (Support, Coding, Analytics) read and search the same Markdown directly, with an optional authenticated Website layered on top.

## How It Works

```mermaid
flowchart LR
    S["Daily Clock<br/>(07:00 UTC schedule)"] --> A
    W["Release Webhook<br/>(HMAC verified -> event)"] --> A
    R["Read-Only PR Reader<br/>(Scoped tool: get_pr / diff)"] -. "when needed" .-> A
    A["Docs Agent<br/>(role_zo_read_only on workspace,<br/>write ONLY inside /workspace/Docs)"] --> C{"Material<br/>change?"}
    C -- "No" --> N["No-op<br/>(advance checkpoint)"]
    C -- "Yes" --> K["Markdown Manual in Knowledge<br/>operations.md · product.md · decisions.md"]
    C -- "Ambiguous intent" --> T["Clarifying Task<br/>(Human handoff to owner)"]
    K -. "optional" .-> P["Authenticated Knowledge Website<br/>(zero idle compute)"]
```

## Patterns Composed

| Pattern | Role in This Blueprint |
| --- | --- |
| **Incoming webhook** | Public HTTPS Function verifies HMAC signatures (`X-Hub-Signature-256`) and dispatches deduplicated `release_shipped@v1` events |
| **Scoped tool** | Read-only `docs-pr-reader` Function allows only `get_pr`, `list_files`, and `get_diff` — the Agent never holds raw GitHub tokens |
| **Living playbook** | Closed 3-chapter ontology (`operations.md`, `product.md`, `decisions.md`) + `EDITORIAL_GUIDE.md` enforce rewrite-in-place, no-op bias, and zero changelog sprawl |
| **Human handoff** | `policy_zo_tasks_create` lets the Agent open a short clarifying task whenever product intent, taste, or workspace drift is ambiguous |
| **Live review page** *(optional)* | Set `docs:enableWebsite=true` to mount an authenticated zero-compute Knowledge Website (`CDN-Cache-Control: private, no-store`, live on refresh) |

## What This Example Deploys

- **Markdown-first Knowledge folder** (`/workspace/Docs-<stack>`) with `README.md`, `EDITORIAL_GUIDE.md`, `CHECKPOINT.json`, `operations.md`, `product.md`, and `decisions.md` (`preserveIfModified: true` so `pulumi up` never overwrites Agent or teammate edits).
- **Incoming release webhook** (`ZoEvent`, HTTP `ZoFunction`, public `ZoWebsite` endpoint, dispatch-only `ZoGrant`).
- **Read-only PR reader Function** (`docs-pr-reader`, strictly read-only allowlist, optional vaulted `ZoConnection`).
- **Docs Maintainer Agent** (`zo:google/gemini-4-neon`, `high` reasoning) with `role_zo_read_only` on the workspace, `policy_zo_knowledge_full_access` strictly on `/workspace/Docs-<stack>`, `policy_zo_tasks_create`, and `policy_zo_functions_use` on the PR reader.
- **Two fresh-session Subscriptions** (`agentSessionPolicy: "new"`): one filtered to the daily `ZoSchedule` (`event_zo_schedule_due_v1`, created paused by default) and one on `release_shipped@v1`.
- **Optional authenticated `ZoWebsite`** (`kind: "kb"`) when `docs:enableWebsite=true`.

## Try It

State is stored locally in `../../.pulumi-state` automatically. The stack deploys cleanly out of the box with zero external secrets required:

```bash
cd examples/self-maintaining-documentation
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi preview
pulumi up
```

### Trigger a live post-deploy review

Send a sample merged-PR release payload to your deployed webhook and watch the Docs Agent evaluate it and update `product.md` in place:

```bash
./scripts/trigger-release.sh
```

### Optional production configuration

```bash
# Pin the webhook & PR reader to one repository and seal secrets in Zo Vault
pulumi config set docs:githubRepo myorg/myrepo
pulumi config set --secret docs:webhookSecret <github-webhook-secret>
pulumi config set --secret docs:githubToken <read-only-github-pat>

# Turn on the daily 07:00 UTC workspace sweep
pulumi config set docs:scheduleLifecycle active

# Optionally add an authenticated browsable portal over /workspace/Docs-<stack>/site
pulumi config set docs:enableWebsite true

pulumi up
```
