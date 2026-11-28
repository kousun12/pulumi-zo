# Shared Slack Bridge (`SlackAgentBridge`)

**Give any agent in your company its own Slack app—without rebuilding webhook security, thread memory, or delivery tracking every single time.**

## Why You Should Care

Most teams talk to their AI helpers in Slack. The problem is that building a *good* Slack bot is surprisingly tricky: Slack requires a signed response in under 3 seconds, long-running agents take 15–60 seconds to think, and if someone replies in a Slack thread three days later, the bot needs to remember the exact conversation it was having.

Without shared plumbing, every team reinvents that machinery from scratch—and half of the bots drop messages, forget context between replies, or leak overly broad permissions. This blueprint packages the entire Slack round trip into one reusable `SlackAgentBridge` building block. Once it exists, giving a brand-new agent its own Slack front door takes six lines of code.

## How It Works

```mermaid
flowchart LR
    A["Teammate messages<br/>a bot in Slack"] --> B["Signed Front Door<br/>(verifies Slack &amp; replies &lt;3s)"]
    B --> C["Thread Router<br/>(matches Slack thread to<br/>one saved conversation)"]
    C --> D["Chosen Agent<br/>(Concierge, Ops, Design, etc.)"]
    D --> E["Reply posted back in<br/>the same Slack thread"]
    C <--> F[("Shared Session Memory<br/>&amp; Delivery Receipts")]
```

1. **A teammate asks in Slack.** They `@mention` or DM a specialist bot in any channel.
2. **The front door checks the badge.** A fast webhook verifies Slack's signature, acknowledges immediately so Slack never times out, and hands the message off asynchronously.
3. **The thread finds its memory.** The router checks a shared table mapping each Slack thread to one agent conversation—so a follow-up question days later picks up right where it left off.
4. **The answer lands in the thread.** The agent responds in the original thread and logs a delivery receipt so duplicate webhook retries never double-post.

## What This Example Deploys

- One shared **Postgres session store** shared across multiple Slack bots.
- One shared **Team Handbook** in Knowledge (read-only for agents).
- Two distinct specialist **Agents** (*Workspace Concierge* and *Ops Q&A Helper*), each wired to Slack in 6 lines via `new SlackAgentBridge(...)`.
- Signed public **webhook URLs**, typed **mention events**, async **reply routers**, and least-privilege **grants** automatically provisioned per bot.

## Try It

```bash
cd examples/slack-agent-bridge
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
