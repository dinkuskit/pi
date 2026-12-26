# Companion Cloudflare Worker

The [Worker](src/index.ts) forwards requests to a Durable Object. The object
stores provider settings and incoming turns in SQLite. A turn marked
`running` means the request was recorded. No model has run at that point.

## Upgrading an existing object

The first open adds a `written_at` integer to the existing provider table.
Older rows start at zero and keep their original contents. Upgrade the
Worker before the plugin.

The `/auth/store` endpoint requires a configured `PI_WORKER_TOKEN` and
a matching bearer. Without a token, the updated plugin keeps credentials
in the store. Authenticated legacy clients can update unversioned rows.
Once a versioned copy arrives, the Worker accepts only a later version
for that provider. Versions more than one minute ahead are refused.
The plugin saves this value with each credential change, including a
refresh. It checks the current destination and credential version again
before sending a copy. The plugin waits up to one second for confirmation.
A timeout leaves the local save intact. A request already in flight can
still reach the Worker, which checks the version before storing it.

## Planned execution

Use [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/) to run
the agent and connect to the store through its permissioned EmDash tools.
Keep proposal reviews in the [store admin](../README.md#review-and-execution).
A model response alone cannot authorize a change. A draft edit needs its own
permission check, revision check and confirmed save.
