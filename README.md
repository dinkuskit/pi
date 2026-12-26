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
| [`shared/`](shared/) | Proposal data and review rules, independent of the UI and model |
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

### Provider and task state

The admin saves the active prompt before contacting the model. A late
response cannot replace a newer task. Steering notes stay in the store.
If a provider times out or returns an incomplete response, Pi saves
**Outcome unconfirmed**. Reloading also shows that warning when a request
is still waiting after 30 seconds. Check the task before sending it again.
The provider may already have accepted it. Pi never retries on reload.
When a provider rejects the request, the task keeps the HTTP status and
guidance for resolving issues such as insufficient credit or missing
model access. It omits the raw error because providers may echo private
prompt text or parts of a credential.

For an unavailable Codex model, Pi may try another model if the task
and connection are still current and enough calls remain to save the
result. A saved reply shows the model reported by the provider, or the
model used in that request if the provider omitted it. Older replies
without a model keep a generic label.
Use **Read more** to page through long saved replies without contacting
the provider again. When Codex exhausts its output limit before returning
any text, the task suggests asking for a shorter response.

If a reply arrives after a different task takes over, copy it before
reloading. If the whole reply cannot fit on that screen, Pi keeps one
separate copy per signed-in user in store storage. Use **Read more** to
continue, then **Discard copy** to remove it. The next such copy replaces
the previous one. If storage is unavailable, Pi warns when it can only
display part of the answer.

The settings record remains authoritative when the companion is offline.
To keep provider credentials in the store, leave the Worker token blank.
To sync copies, configure `PI_WORKER_TOKEN` on the Worker and enter the
matching token in setup. Changing the destination or its token requires a
fresh provider sign-in. Pi only confirms a copy after the Worker acknowledges
the provider and sign-in type. Reconfiguring the store does not erase old Worker
data.

Meta device sign-in keeps the original OAuth access and refresh fields.
Neither value is a Muse model key. These fields still load after an upgrade.
Muse inference and key exchange are outside this release.

## Reconnecting an experimental installation

The plugin ID changed from `dinkus-pi-durable` to `dinkus-pi`. The new
plugin starts in setup. Settings, pending approvals and active turns in
the old plugin do not transfer automatically. Finish any outstanding
work in the old plugin first.

To keep the existing Worker data, keep the original Worker and its Durable
Object namespace. Open the new Pi setup page as an administrator, enter the
original Worker URL, configure access again and choose the model and
collections. Start in read-only mode. Reload the page and verify the
endpoint before retiring the old plugin. Sign in again if prompted.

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
```

## Status

Unpublished scaffold (`0.0.0`, `private: true`). The Worker records incoming
turns. Running the agent, applying approved edits to drafts and connecting
Roam are still planned. MIT.
