# DinkusKit Pi

DinkusKit Pi is an experimental assistant for [EmDash](https://github.com/emdash-cms/emdash)
sites and [DinkusKit](https://github.com/dinkuskit) stores. This repository
contains the `@dinkuskit/pi` plugin and its `@dinkuskit/pi-worker` companion.
The planned agent runtime uses [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/)
on Cloudflare Workers and Durable Objects.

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
| [`src/`](src/) | EmDash admin, editor panel and store-side persistence |
| [`worker/`](worker/README.md) | Companion Worker and Durable Object for provider and turn state |
| [`shared/`](shared/) | Proposal review rules and the provider screen data format |
| [`roam/`](roam/README.md) | Design and acceptance criteria for an optional Roam client |
| [`tests/`](tests/) | Admin and Worker behavior, including concurrent requests |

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

If you switch between experimental builds with the same plugin ID,
finish active writes before switching. Pi keeps reviews in `proposal_ledger`.
The old editor can only see and replace its own `pending_proposals` list.
It may show stale items. Review proposals in the new build. On return,
Pi picks up new legacy submissions by ID and remembers imported IDs even
after their decisions leave the recent history. Older builds cannot undo
a recorded review by resubmitting the old list.

### Connect a provider

1. Configure `PI_WORKER_TOKEN` on a dedicated [companion Worker](worker/README.md)
   and save the same value with its HTTPS URL in EmDash. Without this step
   you can still use the local proposal queue.
2. As an administrator, open **Providers → Connect a provider**. Choose a
   subscription, or select a provider in the separate API key form. The
   selected account is shared with editors of this store. Usage limits and
   charges depend on your provider.
3. For a subscription, use the code on the provider’s page and return to
   **Check sign-in**. To resume after a reload, reopen **Providers**.
   The initiating administrator can cancel. Another administrator sees
   only that sign-in is in progress. An interrupted attempt may need a
   fresh code.
4. Choose one of Pi’s available chat models and select **Use this model**.
   Saving a key does not verify access to a model. You can change models
   or sign out under **Manage provider**. Sign out before changing Workers.
   Disconnecting locally leaves the old Worker’s stored data in place.
   If only its token changes, use **Collections & Connection → Update
   Worker token**. This verifies the new bearer against the same Worker
   and keeps the existing grant reachable. Old provider forms expire.

The Worker calls the same `pi-ai` library behind Pi’s `/login` command.
Pi handles the provider exchange, refresh and sign-out. The store’s
Worker keeps the resulting credential. EmDash stores the Worker connection
and selected provider and model. It does not use your computer’s Pi
account, a Radius account or Pi Roam.

Pi can enable additional models on your GitHub Copilot account when
you approve its device code. Review the confirmation first. Signing out
does not undo those changes. If Meta requires Model API setup, complete
it on the Meta developer site with the same account and sign in again.

This Worker supports the native device flows for OpenAI Codex, GitHub
Copilot on github.com, Kimi Code, Meta Muse and xAI. The Worker builds
labels and model choices from the installed Pi providers. The model
picker shows the full chat list returned by Pi for the connected account.
Copilot checks its account catalog during login and tries to enable eligible
models. Provider policy, plan limits and models missing from this Pi version
can make this list differ from the provider’s own app. The Worker offers a
subset of the CLI methods. The separate OpenAI browser login expects a
local callback listener. Google AI Ultra uses a local callback and its own
OAuth client. Google API keys use separate billing. A Pi upgrade that changes
the subscription catalog needs a compatibility check in the Worker tests.

**Claude Pro and Max** appear in the Pi terminal, including a
[copy-code option](https://github.com/earendil-works/pi/pull/10194).
[Anthropic’s developer rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
exclude offering those subscription credentials to run a third-party app
for other users. Choose **Anthropic** in the API key form to use Claude
here. Anthropic bills API usage separately from the subscription.

### Prompt and reply state

A prompt reserves the local task before a single request to the selected
model. A late reply cannot replace a newer task. An unconfirmed request
may already have reached the provider. Check before retrying. Reloading
does not send another prompt. Recognized provider refusals display safe
guidance without storing the raw error. If the model reaches its output
limit, the reply keeps any text returned and a warning. When Pi reports
an interrupted stream with partial text, the task keeps that text with an
interruption warning.

Use **Read more** to page through long replies. If another task takes over,
the original user can reopen the latest saved overflow reply after a reload.
**Discard copy** removes that separate copy. A later overflow replaces it.
If storage fails, copy the visible answer before leaving the page.

## Reconnecting an experimental installation

The plugin ID changed from `dinkus-pi-durable` to `dinkus-pi`. The new
plugin starts in setup. Settings, pending approvals and active turns in
the old plugin do not transfer automatically. Finish any outstanding
work in the old plugin first.

To keep the existing Worker data, keep the original Worker and its Durable
Object namespace. Open the new Pi setup page as an administrator, enter the
original Worker URL, configure access again and choose the collections. Start in read-only mode. Reload the page and verify the
endpoint before retiring the old plugin. Connect your provider again. Old credential fields are never reinterpreted as Pi login records.

The new deployment name `dinkus-pi-worker` creates a separate installation.
It starts empty even though the SQLite migration and object class are
unchanged. If the new setup fails, keep the original Worker and reopen the
old plugin with its original settings. No data migration runs during setup.

## Optional clients

The store admin is the primary interface on desktop and mobile browsers.
A future [Pi Roam plugin](https://docs.earendil.com/pi/latest/roam) can live
in `roam/` in this repository. It would open the same store-owned work through
the store's permissions. Keep its dependencies and build separate so installing
the EmDash plugin never requires Roam.

## Verification

```sh
npm ci --ignore-scripts
npm run verify:quick
(cd worker && npm ci --ignore-scripts)
npm run verify:full
```

## Status

Unpublished scaffold (`0.0.0`, `private: true`). The Worker supports native Pi provider sign-in and one text response per prompt. A persistent agent session, approved draft edits and Roam integration are still planned. MIT.
