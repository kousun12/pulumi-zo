# Personal Coder Machine (`PersonalCoder`)

**A cloneable, serverless personal cloud coding machine—pre-signed into your Claude, Codex, and Antigravity CLI subscriptions, private to you by default, with safe proxy-injected GitHub access.**

Every developer using multiple AI coding CLIs hits the same friction: you want to spin up isolated cloud machines for parallel branches, long test runs, or remote agent tasks, but setting up toolchains, re-authenticating three separate browser OAuth flows (`claude`, `codex`, `agy`), cloning a large monorepo, and wiring GitHub credentials safely by hand gets old fast. Leaving an always-on cloud box running burns money, and baking a GitHub personal access token into a VM disk or snapshot is a security hazard.

The `PersonalCoder` pattern turns that entire setup into one reusable, serverless workflow. You provision a **protected** coding machine once, install your toolchain and sign in to your personal CLI subscriptions, clone your repository, and save a **protected filesystem snapshot image**. From then on, spinning up a fresh, isolated machine for a new branch takes seconds—every clone boots already signed into your subscriptions, sleeps automatically when idle, wakes on demand, and talks to GitHub strictly through Zo's outbound HTTPS proxy so your GitHub PAT never touches the machine's environment, disk, or snapshots.

## Where This Fits: Workspace-Wide vs. Personal Coders

Teams on Zo typically end up with three distinct coder setups:

| Kind | Identity & Billing | How Code Runs | Best For |
| --- | --- | --- | --- |
| **Workspace-wide coder** | Member-agnostic (shared GitHub App / bot identity; workspace credits) | Shared Zo Agent spins up an ephemeral machine per task | Shared team automation anyone can trigger in chat or Slack |
| **Zo-native personal coder** | Personal GitHub PAT / branch namespace; workspace credits | Dedicated Zo-native Agent runs models in Zo's harness and calls `zo.machine.exec` directly (no CLI subprocess) | Async, remote Zo/Slack dispatch with a least-privilege IAM principal per person |
| **BYO-subscription personal coder** *(this blueprint)* | Personal CLI subscriptions (`claude`, `codex`, `agy`) + personal GitHub PAT via outbound proxy | Serverless Linux VM cloned from your signed-in snapshot image; runs vendor CLIs directly (or via a wrapper agent) | Using your own Claude Max / ChatGPT / Antigravity subscriptions in fast, cloneable cloud sandboxes |

## How It Works

```mermaid
flowchart LR
    subgraph P1["1 · One-time setup & snapshot"]
      A["Base OCI Image<br/>(node:22-bookworm)"] --> B["Protected Coder Machine<br/>(4 vCPU / 8 GiB · auto-stop)"]
      B --> C["Install CLIs &amp; Sign In<br/>(claude · codex · agy + repo)"]
      C --> D[("Protected Snapshot Image<br/>(CLI logins + repo · NO GitHub PAT)")]
    end
    subgraph P2["2 · Serverless clones on demand"]
      D --> E["Parallel Clones<br/>(feature-a, bugfix-b, ...)"]
      F[("Protected GitHub Connection<br/>(fine-grained PAT)")] -. "outbound proxy headers<br/>(github.com + api.github.com)" .-> E
      E --> G["Pull, Push Branches &amp;<br/>Open PRs (main protected)"]
      E --> H["Idle Stop &amp; Auto-Wake<br/>(pay only while active)"]
    end
```

1. **Protected by default, discoverable by the workspace (`View`-only).** Because the machine and its saved snapshot hold your personal CLI sessions (`~/.claude`, `~/.codex`, `~/.gemini/antigravity-cli`), `PersonalCoder` defaults every resource to `visibility: "protected"`—workspace-wide grants (even other Workspace owners) cannot cross the `protected` boundary. With `discoverableByWorkspace: true` (the default), it grants `Workspace members` *only* the narrow `*_view` policies (`policy_zo_machines_view`, `policy_zo_machine_images_view`, `policy_zo_connections_view`): teammates can see the resources and their self-documenting descriptions in lists, while **no one else** can `exec`, read files (`read_bytes`/`list_files`), snapshot the disk, boot a machine from your image (`zo.machine_image.use`), or use your GitHub PAT. *(Set `coder:discoverableByWorkspace false` to keep them completely hidden.)*
2. **GitHub PAT never enters the VM.** Your fine-grained PAT (scoped to Contents + Pull requests read/write on your target repo; org branch protection keeps `main` locked) lives sealed in a `protected` Zo Connection. Zo's outbound HTTPS proxy injects `Authorization: Basic` on `github.com` (for `git clone/fetch/pull/push`) and `Authorization: Bearer` on `api.github.com` (for `gh pr create/list/view`). Nothing secret is written to disk, `/proc/*/environ`, or saved snapshots.
3. **Sign in once, clone forever.** After running `scripts/bootstrap.sh` and completing the headless OAuth flows once on the primary machine, flipping `coder:captureSnapshot` captures a reusable filesystem snapshot. Adding branch labels to `coder:clones` spins up independent serverless clones from that snapshot—each with its own disk and its own proxy-injected GitHub grant.
4. **Serverless economics.** Machines automatically stop after an hour idle (`idleTimeoutSeconds: 3600`) and wake on demand (`autoWake: true`), preserving disk state and CLI sessions while costing nothing while parked.

## What This Example Deploys

- **Base OCI `ZoMachineImage`** (`docker.io/library/node:22-bookworm`, adopted if already imported).
- **Protected `ZoConnection`** for your fine-grained GitHub PAT (either created from a Pulumi secret `coder:githubToken`, or referencing an existing out-of-band connection via `coder:githubConnectionId` so the PAT never enters Pulumi state).
- **Protected `ZoMachine`** (`4 vCPU / 8 GiB RAM`, auto-stop after 1 hour idle, auto-wake enabled) wired with `outboundNetworkPolicies` for `github.com` + `api.github.com` and a scoped `ZoGrant` (`policy_zo_connection_use_credential`).
- **Optional `ZoMachineImage` snapshot** (`captureSnapshot: true`) capturing your signed-in CLIs and cloned repo into a reusable protected image.
- **Optional parallel clone `ZoMachine`s** (`clones: ["feature-a", "bugfix-b"]`) booted from the snapshot, each wired with its own GitHub proxy grant.
- **Bootstrap script** ([`scripts/bootstrap.sh`](scripts/bootstrap.sh)) installing `pnpm`, `bun`, `uv` + Python 3.12, `gh`, `zo`, `rg`, `fd`, `tmux`, `bubblewrap`, and the latest `claude`, `codex`, and `agy` CLIs.

## Provision, Sign In, Snapshot, and Clone

### 1. Create your protected GitHub PAT connection (recommended: keep PAT out of Pulumi state)

Create a fine-grained GitHub PAT scoped to your repository with **Contents: Read and write** and **Pull requests: Read and write** (repository branch rulesets prevent direct pushes to `main`). Store it directly in Zo without echoing it:

```bash
read -rs "PAT?Paste GitHub fine-grained PAT (won't echo): " && echo && \
  PAT="$PAT" python3 -c 'import json,os; print(json.dumps({"display_name":"GitHub (personal-coder)","description":"Protected fine-grained GitHub PAT for personal coder.","visibility":"protected","domain":"github.com","values":{"GH_TOKEN":os.environ["PAT"]}}))' | \
  zo connection create --input-file - --json; unset PAT
```

*(Alternatively, skip this step and pass `pulumi config set --secret coder:githubToken <pat>` to let Pulumi create and manage the protected `ZoConnection`.)*

### 2. Provision the machine with Pulumi

State is stored locally in `../../.pulumi-state` automatically.

```bash
cd examples/personal-coder
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi config set coder:name my-coder
pulumi config set coder:githubConnectionId <res_... from step 1>

pulumi preview
pulumi up
```

### 3. Install CLIs, sign in once, and clone your repo

Run [`scripts/bootstrap.sh`](scripts/bootstrap.sh) on the machine, then trigger the three headless browser login flows (in persistent `tmux` sessions so `zo machine exec`'s 60s timeout never interrupts them):

```bash
MACHINE_ID=$(pulumi stack output machineId)

# Install toolchain + latest claude, codex, and agy CLIs
zo machine exec --machine-id "$MACHINE_ID" --command 'mkdir -p /opt/personal-coder'
# Copy scripts/bootstrap.sh and run in background, then clone your repo:
zo machine exec --machine-id "$MACHINE_ID" --command \
  'git clone https://github.com/<org>/<repo>.git /workspace/<repo>'

# Start headless OAuth / device flows (each prints a URL you finish in your local browser):
#   codex login --device-auth
#   SSH_CONNECTION="1 2 3 4" BROWSER=true claude auth login
#   SSH_CONNECTION="1 2 3 4" SSH_TTY=/dev/pts/0 BROWSER=true agy
```

### 4. Save the snapshot and spin up parallel clones

Once `claude -p`, `codex exec`, and `agy -p` succeed, flip `captureSnapshot` to save a protected image and optionally spawn parallel clones from it:

```bash
pulumi config set coder:captureSnapshot true
pulumi config set --path 'coder:clones[0]' feature-a
pulumi config set --path 'coder:clones[1]' bugfix-b
pulumi up
```

Each clone boots in seconds with all three CLIs already signed in, your repo already checked out, and GitHub pull/push/PR working through the outbound proxy.
