# Customer Support Desk & Weekly Learning Loop

**Resolve routine customer questions quickly, hand delicate conversations to humans with a ready-to-edit draft, and get smarter every Monday from how your team actually replies.**

## Why You Should Care

Customer support is where poorly designed AI hurts a company's reputation fastest. Fully automated bots sound robotic and mishandle angry or billing-sensitive customers, while purely manual queues bury small teams under repetitive questions that are already answered in the docs.

This subsystem splits the job cleanly: **routine questions get fast answers grounded in verified docs, while anything delicate never auto-sends**—instead, it creates a tracked task for a human teammate with a thoughtful draft reply already attached. Then, every Monday morning, a separate learning reviewer compares the AI's drafts against what your team actually sent, distilling safe, verified facts back into the support handbook so the same mistake doesn't happen twice.

## How It Works

```mermaid
flowchart LR
    A["Customer message arrives<br/>(Email, Discord, or Slack)"] --> B["Triage Agent<br/>(reads Voice Rules &amp;<br/>Learned Facts)"]
    B --> C{"Routine or<br/>Delicate?"}
    C -- "Routine FAQ" --> D["Answers using verified docs"]
    C -- "Delicate, Billing,<br/>or Bug" --> E["Creates Human Task<br/>with Draft Reply attached"]
    E --> F["Teammate edits<br/>and sends reply"]
    F -. "Every Monday" .-> G["Learning Curator<br/>updates Learned Facts"]
    G -. "Improves next week" .-> B
```

1. **Every message lands in one queue.** Emails, community posts, and internal support questions enter a single ledger so nothing gets dropped.
2. **Triage checks the rules first.** A read-only Triage Agent reads your voice guidelines and verified facts, classifies the thread, and drafts a response.
3. **Hard guardrails protect sensitive customers.** Deterministic code—not just a prompt—routes billing, outage, bug, or sensitive threads into a human review task instead of auto-sending.
4. **The team's edits teach the desk every Monday.** A weekly curator reviews where humans corrected a draft and updates `LEARNED_FACTS.md` (with zero permission to touch anything else), while a daily zero-cost health check alerts you if any scheduled job went quiet.

## What This Example Deploys

- **Postgres support ledger** (`support_tickets`, `support_learnings`, `job_heartbeats`).
- **Support Knowledge folder** containing `VOICE_AND_RULES.md` and self-updating `LEARNED_FACTS.md`.
- **Zero-LLM Support Ops Function** enforcing hard draft-only escalation into workspace **Tasks**.
- **Two Agents:** read-only *Support Triage Specialist* and *Support Learning Curator* (scoped strictly to `LEARNED_FACTS.md`).
- **Triage Workflow** + **Event Subscription** + **Daily Health Check** & **Weekly Learning** schedules.

## Try It

```bash
cd examples/support-triage-and-learning
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
