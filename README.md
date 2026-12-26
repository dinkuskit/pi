# DinkusKit Pi

DinkusKit Pi is an experimental assistant for [EmDash](https://github.com/emdash-cms/emdash)
sites and [DinkusKit](https://github.com/dinkuskit) stores. This repository
contains the `@dinkuskit/pi` plugin and its `@dinkuskit/pi-worker` companion.
The planned agent runtime uses [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/)
on Cloudflare Workers and Durable Objects.

## Where work lives

The [DinkusKit vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
calls for an operator to be able to pick up work across devices. The first
step here is keeping proposal reviews in the store independently of a chat
or browser session. The store admin is the primary interface on desktop and
phone browsers. Roam will have its own build and dependencies so merchants
can use the EmDash plugin without it.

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

## Verification

```sh
npm ci --ignore-scripts
npm run verify:quick
```

## Status

Unpublished scaffold (`0.0.0`, `private: true`). The Worker records incoming
turns. Running the agent, applying approved edits to drafts and connecting
Roam are still planned. MIT.
