# Pi proposal review and upgrade checks

Head: `ce9a90496b4195e14637d39a8ac74a32aaf84bce`
Base: `d3d8310407e22deee7257f450289c6dfb6eb2bb0`

[PR #3](https://github.com/dinkuskit/pi/pull/3) carries forward the useful
state changes from [#1](https://github.com/dinkuskit/pi/pull/1) on top of the
merged rename. This revision uses Pi's native login and
model APIs. It replaces the earlier DinkusKit OAuth clients and provider
request implementations.

## Checks on this revision

- `bin/verify-pi quick` ran type checking, the registry build and 69 passing
  tests on Node 24.22.1. The EmDash backend was 43,658 bytes.
- After installing the Worker dependencies, `bin/verify-pi full` also ran
  34 [bundled Worker tests](../../worker/tests/native.test.mjs) in Miniflare.
  The Worker was built locally using Wrangler's dry run. All provider
  traffic went to synthetic fixtures.
- The compiled EmDash page opened the native xAI device flow, recovered
  the prompt after reload, selected an xAI model, signed out and saved
  an API key with Pi. The approval exchange, storage across object restarts,
  denial and logout tests never returned a stored credential to the page.
  Copilot and Codex also completed sign-in. The other device flows reached
  the device prompt and cancelled.
  The catalog check compares every built-in provider, account name,
  subscription flag and key method with Pi. The UI check compares
  all nine personal account buttons with Pi’s built-in OAuth methods.
  It also verifies that a new account option appears without a UI edit.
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
fit without horizontal overflow. Selecting xAI emitted `pi_start_xai`.
The copy-code fixture used EmDash’s external link resolver and a synthetic
sign-in page. The masked input submitted the fixture to the expected
action. All captures use synthetic data, with empty credential inputs. The mobile
captures use a browser viewport. No physical device was involved.

| Screen | CSS width | Bytes | SHA-256 |
| --- | ---: | ---: | --- |
| consent | 390 px | 24,944 | `866f8e2a91ca55042a2cd33aa4ecba44fa6ace9ce78e5efeff3011ba2659d86f` |
| copy-code | 390 px | 41,556 | `c0109bbfc057b55b7c8378457c8c68e08de4a2cccdb41a2c0e186123fad146d2` |
| copy-code | 790 px | 44,246 | `f9e0c811c906b95da6e060884eeff06c2a60402be120a43c214d0d1be8d609e5` |
| gateway | 390 px | 39,645 | `14d792f930bcda5d1888e5aa03b0f2b88ddeebe442dfa6edb3d91ed3391f060a` |
| meta | 390 px | 18,634 | `8dd75f76439660492c643fb249b5d93e43141266255578000f7ed8abcc0160d3` |
| models | 390 px | 34,304 | `1adc583f4f7d89aa71e36cd7d7743a5ea039400fa5faed77646011dcd48b4acb` |
| providers | 390 px | 65,386 | `04746d63c014633840aab734f8a20358e09b0d2eef49329c5ea208b9b6d9fc19` |
| providers | 790 px | 72,656 | `3f1d226d52c6646e43aabe1cc38ae33a8479013b3d83d683b1758ac8571c7f9a` |
| share | 390 px | 31,038 | `8b1a4a8e31bad6a15ed64e190047e851960dfa3a579e98f13bbc874f800f7452` |
| store | 390 px | 24,844 | `ec3ef51d1b75365b060bf9783d08d4b020cceac4aebdfb4cae5b5233b549518e` |
| store-key | 390 px | 30,704 | `68c85b5f8e546d77e28424cd29b717b3e89da5d1e8d50b0cba4d8e9bc5c0dcc2` |
| store-xai | 390 px | 29,282 | `14353517ba74c1b5c2771b6a33a504f6e17a53136b2d2949f05014245efa276a` |
| store-xai | 790 px | 32,327 | `5cea86cdd38ef9a5c7c8ca98b5db5283e19efb240d48da05476d9b2a604aeb62` |
| worker-update | 390 px | 21,433 | `eab9ac3c3636a6f987f906c1885b9f57f96368d74b435ab0db5866b112cf7a86` |

[Shared xAI form on this revision](https://github.com/dinkuskit/dinkus-pr-assets/releases/tag/pi-pr-3-ce9a90496b41) · [Earlier provider forms at 94ba06f](https://github.com/dinkuskit/dinkus-pr-assets/releases/tag/pi-pr-3-94ba06f5ed35)

Updating the Worker bearer preserved access to the stored grant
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
reserved no task.

## Provider consent and recovery

The simulated Copilot account listed 30 models recognized by Pi. Pi tried
to enable all 28 eligible models after the user confirmed. The
picker offered those 28 and the one already enabled. The disabled model
and an unrecognized ID were absent.

The compiled Anthropic account button opened Pi’s copy-code flow.
A synthetic reply completed sign-in and exposed the same models as the
library. Sign-out removed the grant. Empty and oversized answers kept
the form open. Wrong-user, wrong-prompt, cancelled and repeated answers
could not trigger an exchange. Two simultaneous submissions caused one
synthetic request. The Meta flow required confirmation before starting
a device login. The separate OpenAI and OpenRouter flows returned a
local callback explanation without starting a remote sign-in. A failed personal refresh stopped before
sending a prompt, even with a shared API key available.

## Account boundaries

Pi 1.11.0 in a clean terminal profile with extensions disabled offered
Anthropic under **Sign in with an account**, with browser and copy-code
options. The check stopped at the choice of method. No account was used.
The EmDash key form rejected a synthetic Claude subscription marker
without sending it. The standalone Worker also rejected it without
changing the saved grant or revision. The separate API key fixture
continued to work.

Two simultaneous initial setup forms produced one save. A stale setup
could not replace a provider or rotate the Worker token. Only a matching
disconnect action could clear a connection for a new setup.

## Standalone Worker and recovered replies

The [deploy button](https://developers.cloudflare.com/workers/platform/deploy-buttons/#limitations)
copies only the Worker project. The previous build failed outside the
full repository. The tests now bundle that isolated source tree with
the installed Worker dependencies. A separate dry run copied just
`worker/src`, the two package files and `wrangler.jsonc` to a fresh
directory. After `npm ci --offline --ignore-scripts --no-audit --no-fund`,
`node_modules/.bin/wrangler deploy --dry-run --outdir dist` succeeded
(627.13 KiB compressed). No Worker was deployed.

Reopening the saved copy of a 200,000-character answer after a task
change kept the interruption or output-limit warning on both pages.

## Personal connections and model coverage

The compiled EmDash and Worker test used two identities on one site.
Reload restored the owner's model for that user alone. Another editor
could neither submit the owner's key form nor manage store credentials.
After opting into shared billing the editor could choose from all 432
OpenRouter chat entries. Removing the key cleared the store selection
while leaving the owner's personal selection intact.

Pi 1.11.0 supplied 43 providers including 42 with key methods.
The fixtures compared the Worker inventory with Pi and matched the
available static chat catalogs. The UI stops before key entry for
a classifier with no chat models, an unconfigured Azure resource
and the incompatible Bedrock transport.
The Radius fixture returned one allowed model, then refused the next
catalog request. No prompt was dispatched. The device tests covered
Copilot, Kimi Code, Meta, OpenAI Codex, Radius and xAI. These tests verify
Pi's interfaces with simulated responses, not subscription entitlement.

## Large catalogs and Worker routing

At 20 pending cards, 20 recent decisions and 432 model options, the old
response exceeded EmDash’s 2,000-node limit. The compiled test now checks
each response against EmDash’s validator, traverses five pages, compares
the full list with Pi, then selects and reopens the last model. The mobile
browser emitted the expected next-page action.

With a synthetic Azure resource, one model per selectable static key
provider reached the simulated transport. All 39 requests received a
controlled denial. The routing-error, incompatible-response and invalid
bearer fixtures left Worker setup unsaved. No live routing changes were
made. Local simulation cannot establish Cloudflare edge routing.

## Sharing and recovery

The old shared OpenAI form accepted a synthetic non-key value which Pi
would treat as a personal sign-in. The compiled form now keeps the key
field empty and asks for a store-owned key. The Worker rejected all four
invalid fixtures, accepted a synthetic API key, exposed the selection
to another editor and removed the grant on sign-out. Format validation
cannot prove who owns a key.

A synthetic Qwen individual plan key previously appeared in the shared
picker and the Worker accepted it for store billing. The regression test
now checks 12 plan or seat methods against the picker and the Worker.
They remain available for personal use. This test verifies which methods
can be shared. The provider and administrator determine actual key ownership.

When a personal recovery copy fails, the task still holds the full
200,000-character fixture. The page warns the editor to copy it before
another task replaces it. The ledger replay check covers old proposal
IDs only. Downgrading settings to an older build with the same plugin ID
is unsupported.

## Repeated submissions and Pi compatibility

Submitting the same rendered form twice while the first request was
pending previously reached the simulated provider twice. The regression
now observes one request. An independent form can dispatch the same
text. Replaying the original after that replacement still fails.
The eleven provider screenshots from the preceding revision rendered
again with the same hashes. The store-key screen exercises the new guard.

## Editor-specific billing and interrupted replies

Three fixtures failed before this revision. The store key test accepted a
synthetic value outside the xAI console key format. The form now explains
that a store key is required and keeps the input empty on rejection. Both
the EmDash form and Worker check the value. This format check applies
only to the shared connection and cannot establish ownership.

Two editors with identical shared selections now receive distinct Send
forms. A form from the previous editor stops before task reservation or
dispatch. A Radius fixture that ends the stream after two text deltas
now returns the visible draft as interrupted. Its internal reasoning
stays out of the receipt and the Worker sends only one model request.

## Codex payloads and the request deadline

Both the pinned release and 1.12.0 call `atob` on unmodified Codex payloads
during sign-in and model dispatch. The new Worker fixture failed at device
sign-in on the previous revision. The [build step](../../worker/src/prepare-pi.mjs)
stages Pi 1.11.0 and fixes just these two decoders. It leaves the installed
package intact and stops on a version or decoder change. See
[upstream #12912](https://github.com/earendil-works/pi/issues/12912).
With a synthetic UTF-8 payload containing both URL-specific characters,
the test now completes Pi device sign-in and observes the expected
account on one model request, followed by a streamed reply. Pi's HTTP
stream passes through the Worker’s last grant and deadline checks.

The previous Worker also ignored an expired deadline. A 25-second
allocation now starts at admin route entry and covers catalog refresh
and generation. This keeps a five-second margin under the default
EmDash budget for returning and saving the answer. The Worker test
observes zero catalog requests after expiry, one when the delay consumes
the remaining time, and zero model requests in both cases. A stalled
stream returns the partial text as interrupted. The admin tests check
that only a confirmed pre-dispatch timeout reports the prompt as unsent.
The local tests use simulated responses. They establish neither live
provider access nor a production latency guarantee.

## Invalid provider settings and multi-block replies

The compiled UI and Worker tests now submit an invalid Cloudflare
account ID and gateway ID separately. The editor gets the relevant
field guidance with a reusable empty form. No supplied value is echoed.
The 390 px gateway capture shows this correction state. The browser
check verified that every input was empty.

A 70 KiB reply previously fit in two inline blocks but lost its recovery
copy when another task replaced it. The regression checks the full copy
for the original editor after displacement or a failed task save.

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
