# Pi proposal review and upgrade checks

Head: `258de40cc5b1773f1c193013fa55c25047105105`
Base: `d3d8310407e22deee7257f450289c6dfb6eb2bb0`

[PR #3](https://github.com/dinkuskit/pi/pull/3) carries forward the useful
state changes from [#1](https://github.com/dinkuskit/pi/pull/1) on top of the
merged rename. This revision uses Pi's native login and
model APIs. It replaces the earlier DinkusKit OAuth clients and provider
request implementations.

## Checks on this revision

- `bin/verify-pi quick` ran type checking, the registry build and 59 passing
  tests on Node 24.22.1. The EmDash backend was 34,502 bytes.
- After installing the Worker dependencies, `bin/verify-pi full` also ran
  13 [bundled Worker tests](../../worker/tests/native.test.mjs) in Miniflare.
  The Worker was built locally using Wrangler's dry run. All provider
  traffic went to synthetic fixtures.
- The compiled EmDash page opened the native Meta device flow, recovered
  the prompt after reload, selected a Muse model, signed out and saved
  an API key with Pi. The approval exchange, storage across object restarts,
  denial and logout tests never returned a stored credential to the page.
  The other four native device flows reached the device prompt and cancelled.
  The catalog check compares the buttons to Pi's built-in subscriptions
  with explicit exceptions for local browser login and Claude.
- The xAI fixture exercised simultaneous refresh requests and sign-out
  during refresh. Two turns shared a refresh. A late result after sign-out
  could neither send a prompt nor restore a login. A synthetic Anthropic
  stream returned text for the selected model. There is no custom model
  fallback or token-copy step in the new flow.
- [Admin tests](../../tests/admin.test.mjs) cover role checks, stale
  connections and selections, redirect refusal, the bridge budget,
  failed saves, uncertain delivery, late replies, pagination and
  access to a saved overflow copy by its owner. The previous manual
  provider exchanges and their fallback-specific tests have been
  replaced by the library integration checks above. Legacy records
  cannot authorize the new flow.
- Competing approvals saved one decision and removed its proposal in
  one write. A lost response was recoverable on reload. A rollback
  submission preserved decisions without restoring reviewed proposals.
  The [TLA+ check](../../docs/tla/README.md) explored 3,228 distinct states
  with no errors. It models proposal decisions only.
- The [SQLite tests](../../tests/worker-compatibility.test.mjs) and
  [legacy endpoint tests](../../tests/worker-state.test.mjs) retain the
  original Worker layout and stale-write protections.

## Visual check

EmDash 1.8.0 BlockRenderer rendered the compiled Providers panel with its
admin stylesheet in an isolated Chromium browser. Both viewport widths
fit without horizontal overflow. Selecting Meta emitted `pi_start_meta`.
The captures show synthetic data with an empty key field. The versioned
review evidence for this source includes the following files.

| Viewport | Bytes | SHA-256 |
| --- | ---: | --- |
| 390 px | 45,081 | `3d7133c94d1ffc0d415e28efba83e8bf7f18d7ea8901e1f275d25dbb73ff405c` |
| 790 px | 48,997 | `335f56dd981b7233743c12c83897cddde7c7627549b530b44bffc00223327b4b` |

The mobile capture uses a browser viewport. No physical device was involved.

The additional 390 px settings capture shows an empty replacement-token
field (21,433 bytes, SHA-256
`eab9ac3c3636a6f987f906c1885b9f57f96368d74b435ab0db5866b112cf7a86`).

## Recovery checks

A change to the same Worker's bearer preserved access to the stored grant
and invalidated the old form. A rejected replacement left settings intact.
After a failed task save, the submitting user could reopen the overflow
copy and keep it when clearing the stalled task. An interrupted model
stream retained its partial answer with a warning. A separate local check
sent a text delta and then held the fixture open beyond the 25-second
deadline. The Worker returned the partial text as interrupted.

## Stale prompt protection

The previous revision sent a prompt when a tab opened before a change
to the selected model. In the new tests, forms submitted after a model,
account or Worker change, sign-out or first login made zero requests and
reserved no task. The provider panel still matched both capture hashes
from source `c209a8661ebbd7869e3d8553f4c21359878f15e8`.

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
