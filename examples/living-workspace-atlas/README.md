# Living Workspace Atlas

**A self-maintaining operating map of your entire company workspace—updated every morning by an agent that fixes the docs, never your production systems.**

## Why You Should Care

Every growing team hits the same wall: half a dozen automations, bots, schedules, and dashboards are running in production, and nobody can answer basic questions like *"What runs overnight?"*, *"Is that bot still turned on?"*, or *"Who should I ask before touching this?"* Static wikis go stale within two weeks because nobody has time to keep them honest.

The Living Workspace Atlas flips documentation into a daily habit run by a strictly bounded **Librarian Agent**. Every morning, it checks what actually changed in the workspace, updates a clean, readable web portal hosted directly from Knowledge (zero build step, zero server to maintain), and opens a short clarifying question only when something genuinely can't be verified.

## How It Works

```mermaid
flowchart LR
    A["Daily Morning Clock<br/>(07:00 schedule)"] --> B["Librarian Agent<br/>(checks recent activity<br/>against saved docs)"]
    B --> C{"Everything<br/>verified?"}
    C -- "Yes" --> D["Updates Atlas pages<br/>in Knowledge"]
    C -- "Missing fact" --> E["Opens short question<br/>for the system owner"]
    D --> F["Live Signed-In Atlas Website<br/>(publishes the instant a file saves)"]
```

1. **The morning clock fires.** A daily schedule wakes the Librarian Agent along with its saved checkpoint from yesterday.
2. **Evidence is checked against the docs.** The agent compares recent workspace changes with the existing Atlas pages and technical index.
3. **Only the explanation changes.** Strict permissions allow the Librarian to write *only* inside the `/workspace/Atlas` folder—it can never alter production databases, schedules, or workflows.
4. **Saving a file publishes the site.** Because the Atlas website points straight at the Knowledge folder (`kind: "kb"`), every edit appears live immediately with zero deploy pipeline.

## What This Example Deploys

- **Knowledge Atlas folder** with starter `index.html`, `style.css`, `EDITORIAL_GUIDE.md`, and `CHECKPOINT.json`.
- **Workspace Librarian Agent** bound to the editorial guide and checkpoint.
- **Scoped write Grant** restricting edits exclusively to the Atlas folder.
- **Daily Schedule** (created paused until you turn it on) and an onboarding **Task**.
- **Zero-compute `ZoWebsite`** serving the Knowledge folder live on `zo.site`.

## Try It

```bash
cd examples/living-workspace-atlas
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
