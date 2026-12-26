# Pi proposal review and upgrade checks

Head: `3eb9ed513511e528884d209f38a42f9a611daf86`
Base: `d3d8310407e22deee7257f450289c6dfb6eb2bb0`

[PR #3](https://github.com/dinkuskit/pi/pull/3) carries forward the useful
state changes from [#1](https://github.com/dinkuskit/pi/pull/1) on top of the
merged rename. The first combined run exposed a schema mismatch. The new
tests also reproduced late replies, incorrect confirmations, stale provider
copies and a change to the meaning of Meta sign-in fields.

## What passed

- `bin/verify-pi quick` ran type checking, the registry build and 90 passing
  tests with Node 24.22.1. The backend bundle was 55,308 bytes.
- [Admin tests](../../tests/admin.test.mjs) exercised the compiled plugin
  against versioned store fixtures. Two competing reviews saved one
  decision. Rejecting every write did not show success. Losing a response
  after a save left a decision that could be read on reload. Old proposal
  arrays and unrecognized entries survived the update.
- Both prompt completion orders and a subsequent prompt selected the
  latest task. Rejected writes did not confirm steering or clearing.
  A failed reply save did not repeat the model call.
- Two copies already in flight kept their original versions when the
  replies arrived in reverse order. A refresh advanced the version on
  the saved credential. A superseded refresh could not commit.
  Explicit denial and expiry took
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

## Additional checks after review

The first review found that saving a note on a second device could hide
the answer to an in-flight prompt. A regression test now pauses the
provider, saves a note from another page and checks that both the note and
answer survive a reload. Controls from an older task cannot clear the
new one or attach a note to it. Duplicate legacy proposal IDs block a
decision and leave the original data intact.

The tests also change the Worker address, verify that the previous
subscription is absent, and confirm that no copy is sent without a
configured Worker token. At the Worker boundary a missing or incorrect
token fails, while the matching test value permits storage. A timestamp
far in the future is rejected without blocking the next valid save.

The [proposal model](../../docs/tla/README.md) passed TLC with 8,709
states generated, 3,228 distinct states and no errors. This is a bounded
check of the protocol. The admin tests exercise the compiled implementation.

A change to either Worker setting invalidates a pending sign-in even
when the address stays the same. Device and authorization code tests
cover this case with simulated responses. A completed task still has
a clear action after the page reloads.

The tests paused the response after a successful settings write and
changed the credential, disabled sync, replaced the Worker or disconnected.
No obsolete copy was sent when the response resumed. In a separate test,
the Worker never acknowledged a refresh. The prompt still reached the
simulated provider and the reply was saved. The one-second wait limits
how long the plugin waits for a response. It cannot recall a request
that has already left the store.

Legacy sign-in completion could replace a newer key when a provider
responded late. Another test held back a device code until a newer
sign-in had started. Both failed before the repair. The compiled plugin
now preserves the newer key and session. Tests for all three device
flows cover changes to Worker settings and cancellation of a newer
sign-in. A failed attempt reservation makes no provider call. A missing
counter recovers from the version on an existing session.

Three mismatched model and provider combinations made no HTTP requests.
A model change during token refresh prevented task reservation and
inference. The matching Anthropic fixture still refreshed once. These
tests address selection of the provider. They do not verify which models
a live provider offers.

Buttons from an older page could cancel or check a newer sign-in.
Tests use the rendered buttons to verify that stale attempts leave the
current session intact and make no request. The new buttons work for
each device flow and for cancellation of a pending Claude sign-in.

Changing settings during Worker sync stopped the prompt before a
reservation. Replacing a task or disconnecting during the reservation
also prevented dispatch. An overdue reservation showed an unconfirmed
outcome and a clear action on reload. The test simulated a delayed reply
and verified that it appeared with a single model call.

A caught provider timeout originally wrote a completed result. The
regression suite checks exceptions, HTTP 408 and 504, empty streams and
partial streams. Each left one unconfirmed request after reload with
no second dispatch. Complete replies and an explicit HTTP 401 refusal
kept their respective completed and failed states.

Worker copies request redirect refusal. A simulated refusal left the
local save intact. Overlapping prompt tests checked both reply orders.
The first browser received its answer and the second task kept its state.

Live inference needs useful rejection messages so an operator knows
whether to sign in again, check billing or choose a model. Tests verify
those categories on the page and after reload, including the last Codex
rejection, without saving raw provider text. A billing refusal, cleared
task or disconnected store stopped further model attempts.

Tests paused a sign-in before the exchange returned and again while
the credential write was waiting. Only the request that consumed the
pending revision could finish or cancel. A Codex stream with an explicit
quota refusal retained billing guidance without raw provider text. A
token-limited Claude response retained the partial draft and a warning
on reload.

Block Kit rejected a single oversized reply string. The workspace now
shortens the preview without modifying the saved reply. The validation
result passed for both ASCII and multibyte drafts on initial display and
reload. Both pages kept the approval queue and clear control. An xAI
length stop retained its draft and a visible truncation warning.

## Host compatibility

Pi targets EmDash and the Cloudflare adapter at 1.8.0. The installed
[runner](https://github.com/emdash-cms/emdash/blob/emdash%401.8.0/packages/cloudflare/src/sandbox/runner.ts)
defaults to 30 subrequests. The registry client's compatibility check
reported a mismatch for an advertised EmDash 1.4.0 and accepted 1.8.0.
The registry does not report the host's adapter version or custom limits.

The compiled admin fixture counts schema, settings, KV and HTTP calls
against a simulated 30-call ceiling. A fresh key used 13 calls, an OAuth
refresh used 20, and refresh with four failed conditional settings writes
used 28. Each sent one prompt and saved a completed task. A separate
10-call simulation blocked both uncontended requests. These checks cover
the specified paths with a simulated provider. They do not measure a
deployed site or establish a bound for arbitrary combinations of retries.

A simulated Codex HTTP 400 with an unsupported-model detail allowed the
existing fallback. An unrelated invalid request made one call. A terminal
response with a max-output-tokens reason retained the partial draft once
and displayed a truncation warning, both with and without earlier deltas.

Run `npm ci --ignore-scripts --no-audit --no-fund` and `bin/verify-pi quick`
from the repository root to repeat the host checks and prompt budget test.

### Refresh and fallback in the same request

The first combined test reached call 31 trying to save a successful
fourth Codex response after a settings conflict. Retries now share the
budget left after reserving a conditional save and reload. The fixture
covers a four-model request, an early stop on a model rejection, and a
contended refresh that finishes saving the new sign-in and stops before
inference. A local sweep of zero through four write conflicts at each
of the two refresh writes covered 25 combinations. None exceeded 30 calls.

Tests also checked a completed refusal with deltas, terminal content or
both, an interrupted stream, the model shown after a fallback and a
settings change, and a legacy reply without a model. A malformed provider
ID no longer replaces the default Worker row. Omitting the ID still selects
the legacy provider. The dry builds and local restart reproduced the same
persisted rows as before.

### Switching builds and reading results

With a shared test store, approve one of two proposals, submit a third
through the editor from `d3d8310`, then reopen the current admin. The
original decision and pending proposal survived. The new submission could
be approved, and the original approval could not be reversed. The [admin
tests](../../tests/admin.test.mjs) repeat the old array write through 21
more submissions to check expiration of the recent history. This assumes
one build at a time. The old editor cannot read the new ledger.

A 62,000-byte reply and a 64 KiB Unicode reply displayed in full. Reading
the rest of a longer reply reconstructed the original text without another
model request. A terminal Codex output limit with no visible text gave
recovery guidance. A 200 HTML page, empty response, rejected write and
mismatched acknowledgements left the local save intact without confirming
a Worker copy. The matching acknowledgement confirmed it. The 25 refresh
and fallback cases still fit the host budget.

### Reading replies after another task takes over

The original 93,000-character response lost its ending when a second
browser submitted a task or when the conditional save failed. Both
fixtures now display the complete answer without changing the newer task.
The 300,003-character case verifies paging, refusal of another user's
request and conditional removal of the separate copy. A refresh followed
by three fallbacks and a replacement immediately after save used 30 calls
including storage of the separate copy. Complete storage failure still
limits what can be shown in a single response.

The sign-in panel describes the current plugin flow. A local credential
save does not establish a live connection. The Meta sign-in fixture
reports that Muse chat remains unavailable. This change does not
implement Pi's native provider login.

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
