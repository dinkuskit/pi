# Companion Cloudflare Worker

Deploy one companion Worker per EmDash site (blogs, magazines, portfolios,
docs, or stores). It runs in its own Cloudflare Worker on your account so it
never affects your site's uptime or checkout.

## Quick deploy with Wrangler

```sh
git clone https://github.com/dinkuskit/pi.git && cd pi/worker
npm ci
npx wrangler secret put PI_WORKER_TOKEN
npx wrangler deploy
```

Set a unique, private `PI_WORKER_TOKEN` (no surrounding whitespace) and paste
the deployed `https://...workers.dev` URL and matching token into the
**Pi Assistant** setup page in EmDash. Keep the SQLite Durable Object binding
and the checked-in `nodejs_compat` flag.

Every request requires `Authorization: Bearer <PI_WORKER_TOKEN>`.
An absent, blank or placeholder (`default`) configuration returns `401`,
as does a missing or incorrect bearer. Use authenticated `GET /health`
to check the Worker itself. It does not contact a model or check sign-in.

[NativePi](src/native.ts) registers Pi’s built-in providers and delegates
login, model discovery, refresh, text generation and logout to `pi-ai`.
After a Pi upgrade, run the bundled tests to check the new catalog and
any changes to Pi’s interactive prompts. See the
[provider guide](../README.md#how-the-provider-list-works).

Wrangler runs [prepare-pi.mjs](src/prepare-pi.mjs) to stage the pinned
package under .wrangler and use it for the three runtime imports. Until
[Pi #12912](https://github.com/earendil-works/pi/issues/12912) is fixed,
the build corrects the two Codex payload decoders in that copy. A Pi version
change stops the build for review. Once Pi handles Base64url on both paths,
remove the build command, aliases and script together. Keep the bundled
login and model request test.

EmDash starts a 25-second deadline at route entry. Provider discovery and
generation share the remaining time, leaving a margin in the default
30-second route for saving replies. Expiry before sending is safe to retry.
If a stream stops after sending, check for a partial reply before retrying.

The plugin derives the editor ID and administrator role from the EmDash
route. Keep the Worker bearer private. It authorizes these assertions for
the whole store. Anyone who controls the Worker or the bearer is trusted.
Use stable EmDash IDs and sign out before retiring an account.

The Durable Object keeps one personal grant per store binding and editor
in SQLite-backed storage. Administrators can also configure one store API
key. Store access excludes OAuth and known plan or seat key methods.
Check Pi’s subscription documentation when upgrading, since Pi 1.11
marks subscription OAuth but lacks this field for API keys. The
administrator must verify ownership and sharing rights for the supplied
key. Each editor chooses which
connection and model to use. The shared workspace still displays prompts
and replies. Older site-wide grants remain separate and require a new
sign-in. The plugin stores selections, not provider credentials.

Device and copy-code approvals wait up to five minutes in memory. Only the
initiating editor sees the prompt. Pi handles the exchange. Each answer
must match the pending attempt and prompt and can be used only once.
Expiry, cancellation or restart may require starting
again. A late refresh cannot replace a newer grant or undo sign-out.
Signing out removes the local grant. Manage provider-side revocation at
the provider.

For Azure, set `AZURE_OPENAI_RESOURCE_NAME` on the companion and confirm
that the selected model has a corresponding deployment. Pi’s Bedrock
adapter rejects custom fetch. The Worker keeps its grant checks in
place and leaves Bedrock unavailable for chat.

## Upgrading an existing object

Pi 0.1.0 through 0.1.2 already use `POST /pi` for provider actions and
chat. Keep the same Worker and Durable Object namespace when upgrading.
The Worker leaves existing SQLite records in place.

The experimental `/auth/store`, `/auth/status` and `/turn` routes have
been retired. Authenticated requests to them return `404`. If you still
use a pre-release build, [finish outstanding work and reconnect](../docs/guide.md#reconnecting-an-experimental-installation)
before relying on the new setup. Old provider records do not grant access.

## Opt-in durable read task (`POST /durable/read-task`)

[DurableReadManager](src/durable-read.ts) runs an opt-in
[Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/) `Harness`
inside `EmDashPiDurableAgent` on SQLite tables prefixed with `pi_durable_`.
Enabling this task leaves `/pi` and the plugin’s draft approval checks unchanged.

### Prerequisites

The route is disabled by default (`404 DISABLED`). To enable it:

1. Configure a non-empty `PI_WORKER_TOKEN` (not `"default"`) and send the
   matching `Authorization: Bearer <PI_WORKER_TOKEN>` header.
2. Set `PI_DURABLE_READ_TASK_ENABLED="true"` on the Worker.
3. Configure one trusted EmDash site authority:
   - Preferred: bind `EMDASH_SITE` as a Cloudflare Service Binding to the
     EmDash host Worker; or
   - Set `EMDASH_SITE_URL` (strict `https://`, no embedded credentials) and a
     separate `EMDASH_SITE_TOKEN` (must differ from `PI_WORKER_TOKEN`).
4. Connect a personal or store provider grant through `POST /pi` first. No new
   provider choices are added.

### Exact capabilities and limits

- **Single reviewed read-only tool:** The Harness installs one extension with
  one tool (`content_get`, `callers: ["model"]`, empty JSON Schema with
  `additionalProperties: false`). The model cannot pass a collection, ID, slug,
  locale, revision, or field name.
- **Explicit saved-field binding:** Every `start` request must specify
  `target: { collection, id, locale, rev, field }`. Implicit `"current"` IDs,
  wildcards, missing revisions/locales, and extra keys are rejected with `400`.
- **No mutations or publishing:** The task exposes no write, draft-save,
  publish, or code-execution tools. Proposal reviews and draft edits remain
  human-gated in EmDash.
- **No self-authorization:** Every `start`, `resume`, `status`, and `result`
  call must carry a live, short-lived, site-issued `selectionToken`. The Worker
  never persists `selectionToken` or provider credentials in Durable Object
  SQLite or Harness transcripts. Scheduled Durable Object alarms only expire
  past-TTL parked tasks with zero active credentials or models.
- **Private results separated from shared tasks:** Each task runs in its own
  `pi-durable` conversation and stores its finding only in private
  `emdash.read_task` state, never in `turns` or `/pi`. Cross-actor, cross-site,
  wrong-binding, revoked, stale, or expired calls fail closed with `403`/`409`.
- **Supported Harness settings and hooks:** Uses `retry: { enabled: false, maxRetries: 0 }`,
  `compaction: { enabled: false }`, `toolExecution: "sequential"`,
  `afterFailedRun: "withdraw"`, `stream: { transport: "sse", maxRetries: 0 }`,
  `maxTurns: 2`, atomic `conversation.admit(tx, ...)`, a `ToolTask` `beforeTool`
  guard (blocks extra args, repeat reads, or revoked access), a `GenerationTask`
  `afterTools` gate (`emdash.post_read_gate` + `ResumeSignal`), and `onWake`.

### Worker endpoint interface

All requests use `POST /durable/read-task` with `Authorization: Bearer <PI_WORKER_TOKEN>`
and common JSON fields `action`, `binding`, `site`, `actor`, and `selectionToken`:

- `action: "start"` — Requires `requestId`, `prompt` (`1..500` chars),
  `target: { collection, id, locale, rev, field }`, and
  `grant: { scope, id, providerId, modelId }`. Optional `checkpoint`
  (`"none"` default, or `"after_read"` to park after the completed read until
  explicit `resume`), `ttlMs` (`1000..300000`, default `300000`), and
  `deadlineAt` (clamped to `25s`). Repeating the same `requestId` for the same
  `(binding, site, actor, target)` returns the existing task; changing `target`
  returns `409 TARGET_MISMATCH`.
- `action: "resume"` — Requires `taskId` and matching active `grant`. Rechecks
  site authority, TTL, and Pi grant before signaling the parked `afterTools`
  gate and completing the same submission without replaying the finished read.
- `action: "status"` — Requires `taskId`. Rechecks site authority and returns
  lifecycle state (`running`, `awaiting_resume`, `done`, `expired`, etc.) and
  `readsCompleted` without disclosing field text or findings.
- `action: "result"` — Requires `taskId`. Rechecks site authority and returns
  the private `finding` only to the owning `(binding, site, actor)` once `done`.

### Trusted site authority contract

The Worker calls two internal POST endpoints on `EMDASH_SITE` / `EMDASH_SITE_URL`:

- `POST /authorize` with `{ site, actor, phase, selectionToken, target }`
  (`phase` is `start`, `before_tool`, `after_tool`, `resume`, `status`, or
  `result`). Must return `200 { "ok": true }` only when the token is valid and
  unexpired, the actor currently holds `content:edit_any`,
  `content:read_drafts`, and scope `content:read`, and `target` matches the
  editor's active explicit saved-field selection.
- `POST /read-field` with `{ site, actor, selectionToken, target }`. Must
  recheck all authorization rules, invoke EmDash's existing read-only MCP
  `content_get` tool under current permissions, verify returned canonical `id`,
  `locale`, and `_rev` (`409` if stale), and return only the single selected
  field string as `200 { "ok": true, collection, id, locale, rev, field, value }`.
  Missing or non-string fields return `422` (`MISSING_FIELD`), distinct from
  `403` (`FORBIDDEN`) and blank strings (`200` with `value: ""`). Hosts can
  wire this contract via `@dinkuskit/pi/host/selected-title`.

## Private durable conversations (`POST /conversations`)

[ConversationsManager](src/conversations.ts) provides private, addressable Pi
Durable conversations inside `EmDashPiDurableAgent` behind the same
`Authorization: Bearer <PI_WORKER_TOKEN>` (`timingSafeEqual`) gate. Every
request requires non-empty trimmed `siteScope` and `actorId` (`<= 128` chars)
and fails closed across editors and sites.

### Actions

All requests use `POST /conversations` with `action`, `siteScope`, and `actorId`:

- `create` / `list` / `get` / `delete` — Manage private `(siteScope, actorId)`
  conversations. Deleting a conversation removes only that conversation’s
  messages and Harness state; it never touches policies, proposals, Designs, or
  external records.
- `send` — Runs a turn bound to a caller-supplied `requestId` using a verified
  personal or store Pi grant (`POST /pi`). Persists a short-lived TTL-bounded
  status receipt (`pi_conv_receipts`, default 5 minutes, pruned via the shared
  Durable Object alarm) and a durable consumed-request marker
  (`pi_conv_consumed_requests`, retained across receipt expiry and conversation
  deletion) containing only status metadata (`requestId`, `conversationId`,
  `state`, timestamps, safe `errorCode`) and never storing prompts, drafts, or
  reply text.
- `status` / `recover` — Recheck `(siteScope, actorId)` and receipt TTL before
  returning status metadata or recovering an existing completed private reply.
  Re-sending or recovering the same `requestId` (including across Durable Object
  or SQLite restarts, receipt expiry, or conversation deletion) never replays a
  model call, tool call, or write; an interrupted in-flight turn transitions to
  `state: "uncertain"` (`errorCode: "INTERRUPTED"`).
- `set_policy` / `get_policy` / `discover_tools` — Configure and inspect
  per-plugin merchant access controls (`off`, `view`, `suggest`) plus
  `disabledTools` scoped per actor or per site (site-wide policy changes require
  `manageStore: true`), and inspect compact live MCP tool summaries discovered
  via [discoverTools](src/tool-discovery.ts) against `EMDASH_SITE` /
  `EMDASH_SITE_URL`.

### Live MCP tool & navigation invariants

- **Site-owned effect contract & read-only start:** Tool effects are NEVER
  derived from tool names, descriptions, or plugin-supplied MCP annotations
  (`readOnlyHint` / `destructiveHint`). Only tools explicitly granted `"read"`
  or `"suggest"` by the site-owned effect contract
  (`POST /_emdash/api/pi/tool-effects`) are executable; any unlisted or
  unverified tool is classified `"unknown"` and blocked under both `view` and
  `suggest`. Plugins default to `view` (read-only tools only). Discovery grants
  zero call permission; policy, live tool metadata, site-owned effects, and live
  site authorization are rechecked before every tool invocation and across
  restarts.
- **Progressive disclosure:** Compact capability summaries are shown first;
  full tool schemas are loaded on demand via `pi_inspect_tool` (`deferred: true`
  with `control.addTools`), and public docs are loaded on demand via
  `pi_lookup_docs` ([docs-lookup.ts](src/docs-lookup.ts)).
- **Fail-closed read-only view navigation hints:** `pi_suggest_navigation`
  attaches verified read-only `{ label, plugin, path, filter?, target?, readOnly: true }`
  hints with zero writes only when `POST /_emdash/api/pi/verify-navigation`
  explicitly confirms `200 { "ok": true }`. If the verifier is absent, returns
  `404` or any non-200 status, revokes access, or reports a revision change (at
  creation or on later `get`/`recover`), the hint downgrades to a safe
  plain-text fallback.

## Verification

Run the [full local checks](../README.md#verification) to exercise the
bundled Worker—including [durable-read.test.mjs](tests/durable-read.test.mjs)
against plain local EmDash 1.8.0 and Miniflare SQLite Durable Objects with
deterministic offline model responses. No account is required.

## Planned execution

Keep proposal reviews in the [store admin](../README.md#review-and-execution).
A model response alone cannot authorize a change. A draft edit needs its own
permission check, revision check and confirmed save.
