# Design & Content Studio

**Turn rough product ideas into clickable wireframe previews for your team—and give writers a focused brand editor grounded in your real voice guidelines.**

## Why You Should Care

AI infrastructure isn't just for DevOps and backend pipelines. Design and marketing teams lose hours every week translating casual Slack requests into tracked specs, sketching first-pass wireframe directions, and repeating the same brand-voice edits across drafts.

This subsystem gives creative teams two immediate superpowers with zero servers to manage: a **Design Partner** that logs every request as a tracked task, stays synced to your real design system, and saves clickable HTML wireframe variations directly into a private team review gallery; plus a **Draftroom Content Editor** paired with a shared folder of reusable brand-voice skills and an instant public showcase page.

## How It Works

```mermaid
flowchart LR
    A["Teammate sends<br/>a design ask"] --> B["Tracked Task Created<br/>(nothing gets lost)"]
    B --> C["Design Partner Agent<br/>(reads live Design System)"]
    C --> D["Saves Brief &amp; Clickable<br/>HTML Wireframes"]
    D --> E["Private Design Reviews Site<br/>(sign-in required; live on save)"]

    F["Writer opens draft"] --> G["Content Editor Agent<br/>(follows Brand Voice skills)"]
    G --> H["Focused Edit Suggestions<br/>&amp; Public Showcase Page"]
```

1. **Every ask is captured.** Whenever someone asks for a prototype or layout exploration, it becomes a tracked task so ideas never vanish in chat scrollback.
2. **Grounded in your real design system.** A recurring refresh keeps the Design Partner's reference docs aligned with your product's current look and components.
3. **Instant clickable previews.** Saving generated HTML wireframes into the Design Reviews folder makes them viewable right away on a signed-in team site—no build step required.
4. **Reusable editorial skills.** Brand guidelines live in a shared Knowledge skills folder attached to the Content Editor, so every draft follows the same voice without pasting giant prompts.

## What This Example Deploys

- **Private Design Reviews Gallery** (`ZoWebsite` serving a Knowledge folder with sign-in required).
- **Public Product Showcase** (`ZoWebsite` serving a public deck/landing page straight from Knowledge).
- **Design Partner Agent** (scoped write access only to the Design Reviews folder) + 15-min context-refresh schedule.
- **Draftroom Content Editor Agent** wired to a reusable `skills/brand-voice.md` skill file.

## Try It

```bash
cd examples/design-and-content-studio
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
