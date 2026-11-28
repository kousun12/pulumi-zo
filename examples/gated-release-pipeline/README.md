# Gated Release Pipeline ("Coding Factory")

**Ship code faster without losing human control—by placing narrow, independent gates between every stage from approved idea to verified production release.**

## Why You Should Care

Most teams are understandably nervous about letting coding agents push straight to production. Giving one agent broad repository access and hoping it does the right thing is a recipe for unapproved scope creep, flaky merges, and silent regressions.

A safer, more scalable model looks like a modern factory line: **humans approve the specification, coding agents work in isolated throwaway cloud machines with short-lived keys, and separate read-only judge agents check every handoff** against one shared source of truth. If anything fails a release check, a single halt switch pauses the whole line until a person inspects and clears it.

## How It Works

```mermaid
flowchart LR
    A["1. Approve Spec<br/>(Human locks what<br/>should be built)"] --> B["2. Build in Isolation<br/>(Coder works in a fresh<br/>ephemeral cloud machine)"]
    B --> C["3. PR Compliance Gate<br/>(Separate Judge compares<br/>PR to the pinned spec)"]
    C -- "Pass" --> D["4. Serialized Release<br/>(One commit at a time;<br/>failure halts the line)"]
    C -- "Mismatch" --> B
    D --> E["5. After-Deploy Watch<br/>(Alerts only if metrics<br/>are new or worse)"]
```

1. **Pin the approved spec.** When a person approves a change, its exact requirements are hashed and locked in the shared release database.
2. **Build in a clean room.** The Coder Agent starts a fresh cloud machine per workstream, receives short-lived credentials at boot (no secrets stored on disk images), opens a pull request, and shuts the machine down when done.
3. **Judge cold against the spec.** An independent, read-only PR Judge compares the pull request against the locked specification—not the Coder's chat history—before marking it eligible to merge.
4. **Ship one at a time, with a big red stop button.** Releases move single-file; any failure flips a shared halt lock so nothing else piles on top of a broken deploy until a human clears it.
5. **Watch quietly after launch.** A standing post-deploy watch checks shipped changes on a schedule and stays quiet unless something is genuinely new or worse.

## What This Example Deploys

- **Shared Postgres state machine** (`change_specs`, `release_line` halt switch, `deploy_checks`).
- **Release Policy Knowledge doc** attached to all agents.
- **Zero-LLM Gate Store Function** handling spec hashing, lock checks, and verdict recording.
- **Three separated Agents:** *Repository Coder*, read-only *PR Compliance Judge*, and *After-Deploy Watch Judge*.
- **Event-driven PR Compliance Workflow** + **Event Subscription** + paused **After-Deploy Watch Schedule**.

## Try It

```bash
cd examples/gated-release-pipeline
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
