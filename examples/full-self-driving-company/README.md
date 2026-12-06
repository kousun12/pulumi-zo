# The Full Self-Driving Company

**A canonical, multi-department autonomous company on Zo Cloud—combining a gated software factory, customer support-to-engineering triage, verified growth, and Cedar-walled finance and fundraising vaults under six pace layers and provable `403` authority boundaries.**

Read the full plain-English architecture walkthrough and visual schematics at:  
**[https://atlas-zo-company.zo.site/ext/full-self-driving-company.html](https://atlas-zo-company.zo.site/ext/full-self-driving-company.html)**

Instead of simulating a CEO/CTO/CMO group chat, this blueprint encodes four concrete operational loops where ordinary code and Postgres enforce the invariants, **10 focused Agents** provide judgment only inside earned boundaries, and human operators act as **engineers and lawmakers** rather than a click-approval queue.

## How It Works

```mermaid
flowchart LR
    C["Customers"] --> S["Support & PII Vault<br/>(company-support-pii)"]
    H["Human Leads<br/>(charter & specs)"] --> F["Software Factory<br/>(SHA-256 specs · cold review)"]
    S -- "anonymized signals" --> F
    F -- "Hop-2 release<br/>+ after-deploy watch" --> DB["Shared Truth<br/>(company-core · Product Guide)"]
    DB -- "verified facts" --> G["Growth & Sales<br/>(immutable hash gate)"]
    DB -. "aggregate KPIs only" .-> R["Fundraising Vault<br/>(company-fundraising)"]
    P["Cedar forbid Walls<br/>+ 4-Tripwire Cutoff"] -. "403 proofs" .-> DB
    R --> DR["Investor Data Room<br/>(static zo.site)"]
    DB --> AT["Company Atlas<br/>(live console)"]
```

## Six Pace Layers (Enforced, Not Advisory)

| Layer (Brand analogy) | Cadence | What changes | Enforcement in this stack |
| --- | --- | --- | --- |
| **1. Drafts & trials** (*Fashion*) | Seconds–minutes | Branches, ticket replies, campaign drafts, Q&A | Scoped Functions; no raw keys; human approval hash before publish |
| **2. Triage & memory** (*Commerce*) | Minutes–hours | Signal themes, Living Playbooks, Product Guide | Folder-scoped `policy_zo_knowledge_*` grants; rewrite in place |
| **3. Plumbing & healing** (*Infrastructure*) | Hours–days | Slot counts, retry limits, watch durations | Postgres `pace_config` `CHECK` constraints (`slots <= 8`, `retries <= 3`) |
| **4. Access & vaults** (*Governance*) | Days–weeks | `ZoGroup`, `ZoGrant`, Cedar `forbid` `ZoPolicy` | Zero Agents hold grant/policy APIs; verified with `403` negative probes |
| **5. Charter & specs** (*Culture*) | Weeks–months | `CHARTER.md`, approved roadmap specs | Read-only ambient `contextFiles`; SHA-256 hash pin on `Ready` |
| **6. Truth & cutoffs** (*Nature*) | Fixed | Semantic KPI SQL, release lock, spend brakes | Separate `invoke` vs. `edit` Cedar `forbid`; 4-tripwire `company-cutoff` |

## What This Example Deploys

- **4 physically isolated Postgres 18 databases:** `company-core`, `company-support-pii`, `company-finance`, and `company-fundraising`.
- **6 `ZoGroup`s + explicit `ZoGroupMember`s + 5 `ZoServiceAccount`s:** `grp-eng-factory`, `grp-release-maintainers`, `grp-support-ops`, `grp-growth-sales`, `grp-finance-admin`, and `grp-founders-raise`.
- **6 custom Cedar `forbid` `ZoPolicy` ceilings:** attached across both `Workspace members` and non-exempt department groups so isolation is bidirectional (engineering cannot enter finance/fundraising or invoke `release-merger`; fundraising cannot query raw support PII; invoking a scoped tool never allows editing its code).
- **6 focused Python Functions:** `company-core-ops` (Hop-1 gate & operational spine), `release-merger` (Hop-2 privileged merger & serialized release line), `support-desk-ops` (PII compartment + one-way scrubbing bridge), `fundraising-bridge` (aggregate-only KPI bridge), `company-cutoff` (4-tripwire auto-recharge-safe spend/failure breaker), and `atlas-console` (live ASGI dashboard).
- **10 specialized Agents (cross-family model split):** *Chief-of-Staff*, *Atlas Maintainer*, *Factory Coder Slot*, *Cold PR Reviewer* (`zo:anthropic/claude-opus-5-5`, separate family from builders), *Ops Watchdog*, *Data Analyst*, *Support Desk*, *Product Triage*, *Growth & Sales Studio*, and *Fundraising & Board Analyst*.
- **4 typed CloudEvents, durable `wf-pr-delivery` Workflow, billing cutoff Subscriptions, and 5 standing Schedules** (all created `paused` for `$0` idle spend).
- **2 authenticated Websites:** the live **Company Atlas Console** (with the Authority Proof Matrix from `authority_audit_log`) and the separate zero-compute static **Investor & Board Data Room** (ready for expiring scoped external credentials).

## Try It

State is stored locally in `../../.pulumi-state` automatically.

```bash
cd examples/full-self-driving-company
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
# Optional: target a specific workspace explicitly
# pulumi config set zo:workspaceId <wsp_...>

# Optional: deploy a lean subset first (all default to true)
# pulumi config set company:enableSupport false
# pulumi config set company:enableGrowth false
# pulumi config set company:enableFinance false
# pulumi config set company:enableFundraising false

# Optional: override cross-family models
# pulumi config set company:primaryModel zo:google/gemini-4-neon
# pulumi config set company:reviewerModel zo:anthropic/claude-opus-5-5

pulumi preview
pulumi up --yes
```

### Verify gates, PII firewall & live `403` Cedar `forbid` isolation

```bash
./scripts/verify.sh
```

The script pins a sample spec, verifies fast-lane `auth/` rejection and tampered-spec (`spec_changed`) rejection, runs a two-hop release through `after-deploy` closure, proves email/phone PII scrubbing across the Support firewall, verifies the immutable-hash growth publish gate, runs a `company-cutoff` preflight check, and mints temporary 15-minute service-account tokens to record live `403` cross-compartment negative probes into the Atlas **Authority Proof Matrix** (revoking all temporary credentials on exit).

When done exploring, tear down every resource cleanly:

```bash
pulumi destroy --yes
```
