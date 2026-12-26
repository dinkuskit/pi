# Pi proposal review and upgrade checks

Head: `1ebcafcdb8289030d3d6f71ef28633fa52083bb6`
Base: `d3d8310407e22deee7257f450289c6dfb6eb2bb0`

[PR #3](https://github.com/dinkuskit/pi/pull/3) carries forward the useful
state changes from [#1](https://github.com/dinkuskit/pi/pull/1) on top of the
merged rename. The first combined run exposed a schema mismatch. The new
tests also reproduced late replies, incorrect confirmations, stale provider
copies and a change to the meaning of Meta sign-in fields.

## What passed

- `bin/verify-pi quick` ran type checking, the registry build and 40 passing
  tests with Node 24.22.1. The backend bundle was 46,192 bytes.
- [Admin tests](../../tests/admin.test.mjs) exercised the compiled plugin
  against versioned store fixtures. Two competing reviews saved one
  decision. Rejecting every write did not show success. Losing a response
  after a save left a decision that could be read on reload. Old proposal
  arrays and unrecognized entries survived the update.
- Both prompt completion orders and a subsequent prompt selected the
  latest task. Rejected writes did not confirm steering or clearing.
  A failed reply save did not repeat the model call.
- A delayed settings response produced an older Worker copy with a lower
  version. A refresh advanced the version on the saved credential. A
  superseded refresh could not commit. Explicit denial and expiry took
  precedence over pending HTTP statuses. A failed counter update left
  the old connection replaceable.
- Existing Meta OAuth values loaded unchanged. A new device sign-in kept
  access and refresh in their original fields. A legacy refresh value
  was never sent as a bearer to a model key service.
- [SQLite upgrade](../../tests/worker-compatibility.test.mjs) reopened
  the original schema, compared every pre-existing column, confirmed the
  new column started at zero and rejected duplicate, stale and unversioned
  copies after the first versioned update. [Worker tests](../../tests/worker-state.test.mjs)
  also exercised a fresh database, legacy writes and malformed requests.

## Repeat the upgrade

Follow the [local restart procedure](../pi-rename/PROOF.md#reproduction)
on this revision. It builds the original and current Workers and restarts
Miniflare against persisted SQLite. The original namespace retained one
provider and both turn IDs. The separate namespace started empty. See
[observed output](restart.txt).

The fixtures use synthetic data and simulated provider responses. These
checks cover local handlers and storage. They do not establish hosted
provider access, a data transfer between plugin IDs, draft execution,
a live agent or an installed Roam client.
