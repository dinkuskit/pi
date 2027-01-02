# DinkusKit Pi integration guide

[Back to Pi](../README.md)

Run commands from the repository root unless a step changes directory.

## Host requirements

Before installing or upgrading Pi, pin both `emdash` and
`@emdash-cms/cloudflare` to **1.8.0** in the host site. Keep the Cloudflare
sandbox's [30-subrequest limit](https://docs.emdashcms.com/deployment/plugin-sandbox/#resource-limits).
The 10-call limit in the 1.4.0 adapter can interrupt a prompt before Pi
saves the reply. The registry checks the advertised EmDash version.
Check the adapter version and any custom limits in the host separately.

## Where work lives

The [DinkusKit vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
calls for an operator to be able to pick up work across devices. The first
step here is keeping proposal reviews in the store independently of a chat
or browser session. The store admin is the primary interface on desktop and
phone browsers.

| Directory | Responsibility |
| --- | --- |
| [`src/`](../src/) | EmDash admin, editor panel and store-side persistence |
| [`worker/`](../worker/README.md) | Companion Worker, Durable Object and [provider screen data format](../worker/src/provider.ts) |
| [`shared/`](../shared/) | Proposal review rules |
| [`roam/`](../roam/README.md) | Design and acceptance criteria for an optional Roam client |
| [`tests/`](../tests/) | Admin and Worker behavior, including concurrent requests |

### Review and execution

A review records what the merchant decided about a particular proposal.
It never saves a page, publishes a change or calls an external service.
A future draft writer must check current permission and the approved content
revision, then confirm the saved result. If the outcome is uncertain, check
the original operation before offering a retry.

The store stops accepting new requests at 100 pending and shows 20 at a time. It
retains the 20 most recent decisions. A stale review cannot overwrite a
decision. If confirmation is lost, reload the queue before taking action.
If old timestamp IDs collide, the store preserves the original queue and
blocks reviews until the records can be distinguished.

Pi keeps reviews in `proposal_ledger`. It imports older
`pending_proposals` entries by ID and remembers those IDs even after
decisions leave the recent history. Replaying an old list cannot reverse
a recorded review.

**Same-ID downgrades are unsupported.** Older experimental builds expect
a site-wide model. They may show setup even with a saved connection.
Saving settings there can discard the binding and disconnect every user
from their stored grants. Keep the new build for the existing site. Test
an older build with separate settings and storage.

### A headline proposal for Canvas

The optional server-side entry point `@dinkuskit/pi/host` connects a selected
Workspace Design to Canvas. The merchant host supplies the authenticated
actor, a project, a read-only Design reader, a site-scoped versioned store,
an authorization callback and a call to the installed Pi plugin. Bind all
of them on the server. Resolve current permissions on every operation.

1. Call `homeHeadlines(...).propose(design, base)` on an explicit request.
   The adapter reads the selected block and sends only its headline and
   a fresh request ID to the authenticated `POST suggest/headline` route.
   Pi uses that editor's current provider. It cannot save or publish.
   Return the route response intact to the adapter. Show its safe error
   message for a failed or unconfirmed request. If delivery is unconfirmed,
   check with the provider before retrying. Never retry automatically.
2. Keep the returned Proposal reference, then call `link(ref)`. Retry a
   failed link with that reference. Calling `propose` again generates a
   new suggestion and may consume more quota.
3. Render the proposal as text. Use `review(ref, "approved")` or
   `review(ref, "rejected")` for the human decision. The proposal and
   review live together in merchant storage, independent of chat, board
   placements, provider connectivity and the recent admin queue.
4. On Preview, resolve the selected ID to `option(ref, label)` under
   current permissions. Canvas checks the option again before an explicit
   human draft save. Workspace can attach the exact saved Design using
   Canvas's review receipt. EmDash owns publication.

Bind the reader to the selected EmDash layout block by its saved `_key`.
Its `blockKey`, `blockType`, `blockVersion` and `field` identify a supported
version-one homepage block:
- `store_hero` or `home_opener`: `headline` (default, 160 chars), `eyebrow` (80 chars), or `deck` (320 chars).
- `query_card`, `collapsible_section` or `spec_table`: `heading` (default, 160 chars).

Two blocks can have the same text, so never select one by its text or position.
Changing the block, field or revision requires a fresh review. Older readers
without block metadata are supported only for the original HomeOpener
`headline` at `store-home-opener`. Never use that fallback for a StoreHero,
another section block, or a non-headline field. For non-headline fields, the
adapter sends `blockType` and `field` alongside `requestId` and `before` to
`POST suggest/headline`.

The page title stays separate. The manual editor needs no model.
See the [runnable host and browser example](../tests/journey/journey.mjs)
and [local verification](../proof/storehero/PROOF.md).

### Connect a provider

1. An administrator deploys a dedicated [companion Worker](../worker/README.md)
   on their Cloudflare account using Wrangler and sets a private `PI_WORKER_TOKEN`:

   ```sh
   git clone https://github.com/dinkuskit/pi.git && cd pi/worker
   npm ci && npx wrangler secret put PI_WORKER_TOKEN && npx wrangler deploy
   ```

   Then paste the deployed `https://...workers.dev` URL and the matching
   `PI_WORKER_TOKEN` into **Step 2 — Connect your Worker** on the **Pi Assistant**
   page in EmDash. When a token is provided, setup verifies connectivity before
   saving. For a same-account `workers.dev` URL, check
   [Worker routing](https://developers.cloudflare.com/workers/previews/resources/#service-bindings)
   on the **calling** EmDash host. Cloudflare recommends
   `global_fetch_strictly_public` there to avoid error 1042. Check the
   impact on other requests from the host before changing that flag.
   The proposal queue works without a Worker.
2. As an editor or administrator, open **Providers → Personal connection**.
   Choose an account button or select an API provider and continue to
   the key form. Use a store you trust. Its Worker stores the credential.
   Your selection follows your EmDash account on this store. Ordinary prompts
   and replies stay private to your EmDash account on this store and
   connection, while proposals submitted for review are shared in the approval
   queue.
3. For a device login, approve the code on the provider’s page and return
   to **Check sign-in**. You can reopen your personal connection after a
   reload or cancel a pending login. For a copy-code login, open the
   provider’s sign-in page and enter its one-time code in the private
   **Finish sign-in** form. An interruption may require a new code.
4. Choose a chat model and select **Use this model**. You can sign out or
   change models under **Personal connection**. Saving a key alone does
   not verify model access. Each provider controls availability and billing.

**Optional store billing.** An administrator can open **Store API access**
and share one store-owned API key with all editors and administrators.
Use a key the provider allows the whole store to use. Pi also supports
[plans with API keys](https://docs.earendil.com/pi/latest/subscriptions).
Known plan and seat methods stay personal. Shared OpenAI and
[xAI](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md)
connections require the provider’s API key format. A key's owner and billing
terms cannot be inferred from the key field alone. Each person
must select a store model and confirm **Use store billing**. A failed
personal request stops. Pi never switches billing sources or retries on
another model automatically. Removing the shared key revokes it for
everyone and preserves personal connections.

Before switching Workers, have each person sign out and remove shared
access. Disconnecting EmDash leaves the old Worker’s data in place.
If only its token changes, use **Collections & Connection → Update
Worker token**. This verifies the new bearer against the same Worker
and keeps existing grants reachable. Old provider forms expire.

### Let Pi look things up

An administrator's question on the **Pi Assistant** page can use the
read-only tools this site allows. Pi never changes anything from that page:
tools that change, suggest or buy are not offered, whatever the site's
settings say. Without a connection, the page answers as before and says
what is missing. Use **Check what Pi can look up** to see the tools. That
check sends nothing to an AI provider.

1. Connect the Worker to the site with a [service binding or site URL](../worker/README.md#prerequisites).
2. Create an EmDash API token for the Worker with only the scopes it needs,
   such as `mcp:tools:<plugin id>`. Never give it `admin`. Save it as the
   Worker secret `EMDASH_SITE_TOKEN`.
3. In EmDash, turn on **MCP tools** for each plugin Pi may ask.
4. The site names the tools that only read, at
   `POST /_emdash/api/pi/tool-effects`. Anything it does not name stays off.

**Everyone who can use lookups sees what that one token can see.** EmDash
checks the token's owner, not the person asking, so only Administrators
get lookups. What Pi finds is sent to that person's AI provider with the
question. The Worker deletes the question, the lookups and the answer once it
replies. It keeps a receipt without their text. If the Worker is stopped
mid-answer, that text can remain in its private storage.

Lookups share the 25 seconds of one answer. If time runs out, ask something
narrower.

### How the provider list works

The Worker reads the built-in providers, sign-in methods and model lists
from its pinned version of `pi-ai`, the library behind Pi’s `/login`.
Updating that dependency updates the catalog on the next build. A local
Pi upgrade or a terminal extension has no effect on the deployed Worker.
A new prompt or callback type may need Worker support. The
[compatibility tests](../worker/tests/native.test.mjs) compare the compiled
UI and Worker with Pi and exercise both device and copy-code sign-in.

- Every account method in Pi’s built-in catalog gets a personal sign-in
  button. When Pi offers several methods the Worker picks a remote one.
  Pi 1.11.0 supports device sign-in for GitHub Copilot (github.com), Kimi
  Code, Meta, OpenAI Codex, Radius and xAI. Copilot asks for
  confirmation because Pi may enable eligible models on the account.
  Signing out does not reverse that change.
- The picker shows the full chat catalog Pi returns for the selected
  provider, with up to 100 models per page. Pi can return a static catalog even if a particular plan
  excludes a model. For dynamic catalogs the Worker refreshes the list
  again before sending. A failed refresh stops the request.
- Before asking for a key, the picker explains when a provider only
  supports classification, when Azure needs a Worker resource name,
  or when Pi’s Bedrock adapter cannot enforce the Worker’s request
  checks. These providers remain visible in the catalog.
- Codex uses Pi’s device sign-in. The [Worker build](../worker/README.md)
  corrects how Pi 1.11.0 reads Base64url account data during sign-in
  and when sending a prompt. Both paths have offline tests.
- The separate OpenAI and OpenRouter browser flows need local callbacks.
  The terminal registers Google AI Ultra with an additional OAuth client.
  If Pi cannot start a local listener, the panel explains how to use
  OpenAI Codex device sign-in or an OpenRouter API key.
- **Anthropic** offers [copy-code sign-in in Pi](https://github.com/earendil-works/pi/pull/10194).
  [Anthropic’s developer rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
  restrict third-party apps from offering Claude plan login or using plan
  credentials. Check authorization before enabling this integration.
  Anthropic API keys are billed separately.
- **Meta** requests approval before Pi enables Model API access. Usage may
  incur separate charges. [Muse Code subscriptions](https://dev.meta.ai/help/subscriptions/what-is-a-muse-code-subscription)
  cover its CLI.

### Prompt and reply state

Each rendered Send form can start one model request. Repeated submissions
of that form stop, even after another task starts. To send again, use the
new form. If an older tab can no longer reserve a prompt, reload and check
your current task first. A prompt reserves your local task before a single
request to the selected model. Active tasks and saved overflow reply copies
are private to your EmDash account, scoped to this store and Worker
connection binding, so simultaneous sends by different editors do not block
or overwrite each other. Proposals submitted for review remain separate in
the shared approval queue. Legacy shared `active_turn` records are left
intact in storage and stay outside new private history.

A late reply cannot replace a newer task or another editor’s task. If a
connection drops before completion is recorded, reloading reports an
unconfirmed outcome (`I can’t confirm whether this finished.`) without
sending another prompt automatically. Check before retrying. Recognized
provider refusals display safe guidance without storing the raw error. If
the model reaches its output limit, the reply keeps any text returned and a
warning. When Pi reports an interrupted stream with partial text, the task
keeps that text with an interruption warning.

For recognized products and workflows, an admin Send can also look up
public DinkusKit documentation. The Worker searches with fixed topic labels,
not your prompt or site data. The same model request selects supporting
articles or none. If the model omits a valid selection, Pi labels the
articles as retrieved rather than cited.

Use **Read more** to page through long replies. If another of your tasks
takes over, you can reopen your latest saved overflow reply after a reload.
**Discard copy** removes that separate copy. A later overflow replaces it.
If storage fails, copy the visible answer before leaving the page.

## Reconnecting an experimental installation

The plugin ID changed from `dinkus-pi-durable` to `dinkus-pi`. The new
plugin starts in setup. Settings, pending approvals and active turns in
the old plugin do not transfer automatically. Finish any outstanding
work in the old plugin first.

Keep the same Worker and Durable Object namespace to preserve stored data.
Deploying under the new name `dinkus-pi-worker` creates a separate, empty
installation if your previous Worker used another name.

The upgraded Worker no longer supports the experimental plugin’s provider
sync. Update the Worker and plugin together. In the new plugin’s setup page,
enter the original Worker URL as an administrator, configure access again
and select collections. Start in read-only mode. Reload the page, verify
the endpoint and reconnect your provider before retiring the old plugin.
A provider connection requires a fresh sign-in.

## Optional clients

The store admin is the primary interface on desktop and mobile browsers.
A future [Pi Roam plugin](https://docs.earendil.com/pi/latest/roam) can live
in `roam/` in this repository. It would open the same store-owned work through
the store's permissions. Keep its dependencies and build separate so installing
the EmDash plugin never requires Roam.

## Try the npm package locally

Use Node from `.nvmrc`. Run `npm ci --ignore-scripts`, then `npm pack` from the repository root.
Packing rebuilds the descriptor and sandbox and checks the Registry backend size.
Install the resulting tarball in an EmDash host with the versions above.

```sh
npm install /path/to/dinkuskit-pi-0.1.2.tgz
```

The default export is the plugin descriptor. Its entry point resolves to
`@dinkuskit/pi/sandbox`. Use `@dinkuskit/pi/host` only in trusted host code.
The companion Worker needs separate setup. This npm tarball neither provisions
the Worker nor creates an EmDash Registry listing.

See the [isolated install check](../proof/npm-preview/PROOF.md) for a local test without provider calls.

## Verification

```sh
npm ci --ignore-scripts
npm run verify:quick
(cd worker && npm ci --ignore-scripts)
npm run verify:full
```

## Status

The Worker supports native Pi provider sign-in, one text response per `/pi` prompt, and an opt-in [Pi Durable read-only field task](../worker/README.md#opt-in-durable-read-task-post-durableread-task) over a trusted site authority backed by EmDash MCP `content_get`. A merchant can preview a proposed hero headline in Canvas before explicitly saving a draft. General persistent agent sessions and Roam integration are still planned. MIT.
