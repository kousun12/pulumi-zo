import * as pulumi from "@pulumi/pulumi";
import { GENERIC_ENVELOPE_SCHEMA, GENERIC_OUTPUT_SCHEMA, ZoAuthConfig } from "../client";
import { ZoDatabase } from "../resources/database";
import { ZoEvent, ZoSubscription } from "../resources/events";
import { ZoFunction, ZoFunctionCredentialSlot } from "../resources/functions";
import { ZoGrant, ZoServiceAccount } from "../resources/identity";
import { ZoWebsite } from "../resources/websites";

export interface SlackAgentBridgeArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  /** Short URL-safe identifier (e.g. `design-bot`, `workspace-bot`). */
  slug: string;
  /** Human-readable name shown on Zo resources. */
  displayName: string;
  /** Target Zo Agent ID that will answer Slack threads. */
  agentId: pulumi.Input<string>;
  /** Optional existing Postgres database ID (if omitted, creates a dedicated session DB). */
  databaseId?: pulumi.Input<string>;
  /** Optional workspace ID (auto-resolved when creating a DB; pass when supplying existing `databaseId`). */
  workspaceId?: pulumi.Input<string>;
  /** Optional Zo Connection credential slot for Slack signing secret verification. */
  signingSecretSlot?: pulumi.Input<ZoFunctionCredentialSlot>;
  /** Optional Zo Connection credential slot for Slack bot token replies. */
  botTokenSlot?: pulumi.Input<ZoFunctionCredentialSlot>;
  /** Optional shared tag applied to all bridge resources. */
  tag?: pulumi.Input<string>;
}

const BRIDGE_SCHEMA_SQL = `
create table if not exists slack_thread_sessions (
  app_slug text not null,
  channel_id text not null,
  thread_ts text not null,
  agent_session_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (app_slug, channel_id, thread_ts)
);

create table if not exists slack_deliveries (
  event_id text primary key,
  app_slug text not null,
  channel_id text not null,
  thread_ts text not null,
  status text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
`;

const INBOUND_PY = `"""Signed Slack Events API webhook receiver -> Zo Event bus (returns <3s)."""
from __future__ import annotations
import hashlib, hmac, json, os, time
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
EVENT_ID: str = CFG["mention_event_id"]
APP_SLUG: str = CFG["app_slug"]

def _verify_slack_sig(headers: dict[str, str], raw_body: bytes) -> bool:
    secret = os.environ.get("SLACK_SIGNING_SECRET", "")
    if not secret:
        return True  # Allow dry-run testing before Slack connection slot is bound
    ts = headers.get("x-slack-request-timestamp", "")
    sig = headers.get("x-slack-signature", "")
    if not ts or not sig:
        return False
    try:
        if abs(time.time() - int(ts)) > 300:
            return False
    except ValueError:
        return False
    basestring = f"v0:{ts}:".encode("utf-8") + raw_body
    expected = "v0=" + hmac.new(secret.encode("utf-8"), basestring, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, sig)

async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
    chunks: list[bytes] = []
    while True:
        msg = await receive()
        chunks.append(msg.get("body", b""))
        if not msg.get("more_body", False):
            break
    raw_body = b"".join(chunks)
    headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}

    if scope.get("method") == "GET":
        body = json.dumps({"ok": True, "bridge": APP_SLUG}).encode("utf-8")
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": body})
        return

    if not _verify_slack_sig(headers, raw_body):
        await send({"type": "http.response.start", "status": 401, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": b'{"error":"invalid_signature"}'})
        return

    payload = json.loads(raw_body.decode("utf-8") or "{}")
    if payload.get("type") == "url_verification":
        body = json.dumps({"challenge": payload.get("challenge", "")}).encode("utf-8")
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": body})
        return

    ev = payload.get("event") or {}
    if ev.get("bot_id") or ev.get("subtype"):
        await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": b'{"ok":true,"ignored":"bot_or_subtype"}'})
        return

    zo = scope["state"]["zo"].zo
    zo.request("POST", "/zo-system-api/v1/invoke", json_body={
        "action": "zo.event.dispatch",
        "input": {
            "event_id": EVENT_ID,
            "data": {
                "slack_event_id": str(payload.get("event_id") or ev.get("ts") or ""),
                "channel_id": str(ev.get("channel") or ""),
                "thread_ts": str(ev.get("thread_ts") or ev.get("ts") or ""),
                "user_id": str(ev.get("user") or ""),
                "text": str(ev.get("text") or "")[:4000],
            },
        },
        "options": {"version": 1},
    })
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": b'{"ok":true,"queued":true}'})
`;

const REPLY_PY = `"""Thread-to-session router: resumes one Zo Agent session per Slack thread and records receipt."""
from __future__ import annotations
import json, os, urllib.request
from pathlib import Path
from typing import Any

CFG = json.loads((Path(__file__).parent / "runtime_config.json").read_text(encoding="utf-8"))
DATABASE_ID: str = CFG["database_id"]
AGENT_ID: str = CFG["agent_id"]
APP_SLUG: str = CFG["app_slug"]

def zo_call(zo: Any, action: str, inp: dict[str, Any]) -> Any:
    resp = zo.request("POST", "/zo-system-api/v1/invoke", json_body={"action": action, "input": inp, "options": {"version": 1}})
    if isinstance(resp, dict) and resp.get("ok") is False:
        raise RuntimeError(f"{action} failed: {resp.get('error')}")
    return resp.get("result") if isinstance(resp, dict) else resp

def db_query(zo: Any, sql: str, params: list[Any]) -> list[dict[str, Any]]:
    res = zo_call(zo, "zo.database.query", {"database_id": DATABASE_ID, "sql": sql, "params": params})
    first = (res.get("results") or [{}])[0]
    cols = [c["name"] for c in first.get("columns", [])]
    return [dict(zip(cols, r)) for r in first.get("rows", [])]

def db_execute(zo: Any, sql: str, params: list[Any]) -> None:
    zo_call(zo, "zo.database.execute", {"database_id": DATABASE_ID, "statements": [{"sql": sql, "params": params}]})

def post_slack_reply(channel_id: str, thread_ts: str, text: str) -> dict[str, Any]:
    token = os.environ.get("SLACK_BOT_TOKEN", "")
    if not token:
        return {"dry_run": True, "posted": False}
    req = urllib.request.Request(
        "https://slack.com/api/chat.postMessage",
        data=json.dumps({"channel": channel_id, "thread_ts": thread_ts, "text": text[:3900]}).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8"))

def handler(envelope: dict[str, Any], context: Any) -> dict[str, Any]:
    zo = context.zo
    data = envelope.get("data") or {}
    slack_event_id = str(data.get("slack_event_id") or envelope.get("id") or "")
    channel_id = str(data.get("channel_id") or "")
    thread_ts = str(data.get("thread_ts") or "")
    text = str(data.get("text") or "").strip()

    seen = db_query(zo, "select status from slack_deliveries where event_id = $1", [slack_event_id])
    if seen:
        return {"ok": True, "deduplicated": True, "event_id": slack_event_id}

    existing = db_query(
        zo,
        "select agent_session_id from slack_thread_sessions where app_slug = $1 and channel_id = $2 and thread_ts = $3",
        [APP_SLUG, channel_id, thread_ts],
    )
    send_inp: dict[str, Any] = {"agent_id": AGENT_ID, "message": text}
    if existing:
        send_inp["session_id"] = existing[0]["agent_session_id"]

    sent = zo_call(zo, "zo.agent.send", send_inp)
    session_id = str(sent.get("session_id") or (existing[0]["agent_session_id"] if existing else ""))
    reply_text = str(sent.get("reply") or sent.get("text") or "Queued for review.")

    if session_id:
        db_execute(
            zo,
            """
            insert into slack_thread_sessions (app_slug, channel_id, thread_ts, agent_session_id, updated_at)
            values ($1, $2, $3, $4, now())
            on conflict (app_slug, channel_id, thread_ts)
            do update set agent_session_id = excluded.agent_session_id, updated_at = now()
            """,
            [APP_SLUG, channel_id, thread_ts, session_id],
        )

    slack_res = post_slack_reply(channel_id, thread_ts, reply_text)
    db_execute(
        zo,
        "insert into slack_deliveries (event_id, app_slug, channel_id, thread_ts, status, detail) values ($1, $2, $3, $4, 'delivered', $5::jsonb) on conflict do nothing",
        [slack_event_id, APP_SLUG, channel_id, thread_ts, json.dumps({"session_id": session_id, "slack": slack_res})],
    )
    return {"ok": True, "session_id": session_id, "slack": slack_res}
`;

/**
 * Reusable Pulumi ComponentResource that gives any Zo Agent a signed Slack webhook
 * front door, persistent thread-to-session routing in Postgres, and idempotent delivery receipts.
 */
export class SlackAgentBridge extends pulumi.ComponentResource {
  public readonly databaseId: pulumi.Output<string>;
  public readonly mentionEventId: pulumi.Output<string>;
  public readonly mentionEventType: pulumi.Output<string>;
  public readonly inboundFunctionId: pulumi.Output<string>;
  public readonly replyFunctionId: pulumi.Output<string>;
  public readonly webhookUrl: pulumi.Output<string>;

  constructor(name: string, args: SlackAgentBridgeArgs, opts?: pulumi.ComponentResourceOptions) {
    super("zo:components:SlackAgentBridge", name, {}, opts);

    const childOpts: pulumi.CustomResourceOptions = { parent: this };
    const safeSlug = args.slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const eventSlug = safeSlug.replace(/-/g, "_");

    let dbIdOut: pulumi.Output<string>;
    if (args.databaseId) {
      dbIdOut = pulumi.output(args.databaseId);
    } else {
      const db = new ZoDatabase(
        `${name}-db`,
        {
          auth: args.auth,
          displayName: `${args.displayName} Slack Sessions`,
          description: "Persistent Slack thread-to-Agent session map and delivery receipts.",
          schemaSql: BRIDGE_SCHEMA_SQL,
          tag: args.tag,
        },
        childOpts,
      );
      dbIdOut = db.databaseId;
    }

    const sa = new ZoServiceAccount(
      `${name}-sa`,
      {
        auth: args.auth,
        name: `slack-bridge-${safeSlug}`,
        description: `Least-privilege runtime principal for ${args.displayName} Slack bridge.`,
        tag: args.tag,
      },
      childOpts,
    );

    const mentionEvent = new ZoEvent(
      `${name}-mention-event`,
      {
        auth: args.auth,
        name: `slack_bridge_${eventSlug}.mention`,
        displayName: `${args.displayName} Slack Mention`,
        description: "Emitted when a verified Slack message arrives for this agent.",
        payloadSchema: {
          type: "object",
          additionalProperties: false,
          required: ["slack_event_id", "channel_id", "thread_ts", "text"],
          properties: {
            slack_event_id: { type: "string", maxLength: 120 },
            channel_id: { type: "string", maxLength: 64 },
            thread_ts: { type: "string", maxLength: 64 },
            user_id: { type: "string", maxLength: 64 },
            text: { type: "string", maxLength: 4000 },
          },
        },
        filterPaths: ["/channel_id", "/thread_ts"],
        tag: args.tag,
      },
      childOpts,
    );

    const inboundFn = new ZoFunction(
      `${name}-inbound-fn`,
      {
        auth: args.auth,
        displayName: `slack-inbound-${safeSlug}`,
        description: `Verifies Slack webhooks for ${args.displayName} and dispatches Zo events within 3s.`,
        files: { "main.py": INBOUND_PY },
        runtimeConfig: {
          mention_event_id: mentionEvent.eventId,
          app_slug: safeSlug,
        },
        timeoutSeconds: 15,
        invokeEnabled: false,
        httpEnabled: true,
        ...(args.signingSecretSlot ? { credentialSlots: [args.signingSecretSlot] } : {}),
        tag: args.tag,
      },
      childOpts,
    );

    const inboundEventGrant = new ZoGrant(
      `${name}-inbound-event-grant`,
      {
        auth: args.auth,
        assigneeType: "function",
        assigneeId: inboundFn.functionId,
        scopeType: "event",
        scopeId: mentionEvent.eventId,
        policyIds: ["policy_zo_events_use"],
      },
      childOpts,
    );

    const replyFn = new ZoFunction(
      `${name}-reply-fn`,
      {
        auth: args.auth,
        displayName: `slack-reply-${safeSlug}`,
        description: `Routes Slack threads to persistent Agent sessions and posts replies for ${args.displayName}.`,
        files: { "main.py": REPLY_PY },
        runtimeConfig: {
          database_id: dbIdOut,
          agent_id: args.agentId,
          app_slug: safeSlug,
        },
        inputSchema: GENERIC_ENVELOPE_SCHEMA,
        outputSchema: GENERIC_OUTPUT_SCHEMA,
        timeoutSeconds: 180,
        invokeEnabled: true,
        httpEnabled: false,
        ...(args.botTokenSlot ? { credentialSlots: [args.botTokenSlot] } : {}),
        tag: args.tag,
      },
      childOpts,
    );

    const replyDbGrant = new ZoGrant(
      `${name}-reply-db-grant`,
      {
        auth: args.auth,
        assigneeType: "function",
        assigneeId: replyFn.functionId,
        scopeType: "database",
        scopeId: dbIdOut,
        policyIds: ["policy_zo_database_execute"],
      },
      childOpts,
    );

    const replyAgentGrant = new ZoGrant(
      `${name}-reply-agent-grant`,
      {
        auth: args.auth,
        assigneeType: "function",
        assigneeId: replyFn.functionId,
        scopeType: "agent",
        scopeId: args.agentId,
        policyIds: ["policy_zo_agents_use"],
      },
      childOpts,
    );

    const saReplyGrant = new ZoGrant(
      `${name}-sa-reply-grant`,
      {
        auth: args.auth,
        assigneeType: "service_account",
        assigneeId: sa.serviceAccountId,
        scopeType: "function",
        scopeId: replyFn.functionId,
        policyIds: ["policy_zo_functions_use"],
      },
      childOpts,
    );

    const saEventGrant = new ZoGrant(
      `${name}-sa-event-grant`,
      {
        auth: args.auth,
        assigneeType: "service_account",
        assigneeId: sa.serviceAccountId,
        scopeType: "event",
        scopeId: mentionEvent.eventId,
        policyIds: ["policy_zo_events_read"],
      },
      childOpts,
    );

    new ZoSubscription(
      `${name}-mention-sub`,
      {
        auth: args.auth,
        displayName: `${args.displayName} Slack Mention -> Reply Router`,
        eventId: mentionEvent.eventId,
        handlerResourceType: "function",
        handlerResourceId: replyFn.functionId,
        handlerEntrypoint: "invoke",
        inputContractVersion: 1,
        inputContractKind: "generic_envelope",
        executionPrincipalId: sa.serviceAccountId,
        tag: args.tag,
      },
      { ...childOpts, dependsOn: [saReplyGrant, saEventGrant, replyDbGrant, replyAgentGrant] },
    );

    const webhookSite = new ZoWebsite(
      `${name}-webhook-site`,
      {
        auth: args.auth,
        slug: `slack-${safeSlug}`,
        displayName: `${args.displayName} Slack Webhook`,
        description: "Public signed Slack Events API receiver endpoint.",
        functionId: inboundFn.functionId,
        deploymentId: inboundFn.deploymentId,
        access: "public",
        tag: args.tag,
      },
      { ...childOpts, dependsOn: [inboundEventGrant] },
    );

    this.databaseId = dbIdOut;
    this.mentionEventId = mentionEvent.eventId;
    this.mentionEventType = mentionEvent.eventType;
    this.inboundFunctionId = inboundFn.functionId;
    this.replyFunctionId = replyFn.functionId;
    this.webhookUrl = webhookSite.url;

    this.registerOutputs({
      databaseId: this.databaseId,
      mentionEventId: this.mentionEventId,
      mentionEventType: this.mentionEventType,
      inboundFunctionId: this.inboundFunctionId,
      replyFunctionId: this.replyFunctionId,
      webhookUrl: this.webhookUrl,
    });
  }
}
