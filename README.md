# DinkusKit Pi

DinkusKit Pi is an experimental assistant for [EmDash](https://github.com/emdash-cms/emdash)
sites and [DinkusKit](https://github.com/dinkuskit) stores. This repository
contains the `@dinkuskit/pi` plugin and its `@dinkuskit/pi-worker` companion.
The planned agent runtime uses [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/)
on Cloudflare Workers and Durable Objects.

## Intended architecture

1. **Sandboxed EmDash Registry Plugin (`src/` → `dinkus-pi`):**
   - Declarative Block Kit admin page (`/_emdash/admin/pi`) where site
     owners connect their companion Worker URL, pick a Pi subscription model,
     send prompts/steers, and review `WAITING_FOR_HUMAN` approval cards.
   - Uses capability-gated host APIs (`schema:read`, `content:read`,
     `admin.editor-draft:read`, `admin.editor-draft:patch`, `network:request`)
     and fits comfortably within the `128 KiB` Registry `backend.js` bundle cap.
2. **Companion Cloudflare Worker + Durable Object (`worker/`):**
   - Runs `@earendil-works/pi-durable` backed by Durable Object SQLite
     (`ctx.storage.sql`) and tool-boundary steering (`whenBusy: "steer"`).
   - Connects back to the EmDash site's native MCP server so it can work with
     core CMS content or any installed DinkusKit plugins (`Commerce`,
     `Payments`, `Ship`) without sandbox plugin-to-plugin coupling.

## Optional clients

The store admin is the primary interface on desktop and mobile browsers.
A future [Pi Roam plugin](https://docs.earendil.com/pi/latest/roam) can live
in `roam/` in this repository. It would open the same store-owned work through
the store's permissions. Keep its dependencies and build separate so installing
the EmDash plugin never requires Roam.

## Verification

```sh
npm install
npm run verify:quick
```

## Status

Unpublished scaffold (`0.0.0`, `private: true`). The Worker records incoming
turns. End-to-end agent execution, saved draft approvals and the optional
Roam client are still planned. MIT.
