# Companion Cloudflare Worker

The [Worker](src/index.ts) forwards requests to a Durable Object. The object
stores provider settings and incoming turns in SQLite. A turn marked
`running` means the request was recorded. No model has run at that point.

## Planned execution

Use [Pi Durable](https://earendil.com/posts/pi-durable-on-cloudflare/) to run
the agent and connect to the store through its permissioned EmDash tools.
Keep proposal reviews in the [store admin](../README.md#review-and-execution).
A model response alone cannot authorize a change. A draft edit needs its own
permission check, revision check and confirmed save.
