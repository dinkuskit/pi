# Change this… · Page title

This is a **suggestion**, not an edit. In the editor sidebar for a saved
Page, choose **Use current title**, review the snapshot and edit the
instruction, then **Send**. Discard dismisses the result; it does not undo
your typing. Keep typing during autosave. If the title changes, choose
**Use current title** again and review the new snapshot. Reselecting keeps
your words but does not send them. A full reload, closing the editor or
losing access can clear the form. The panel needs an editor with a model
selected, Pages enabled and site authority set to propose with approval. It accepts a nonblank,
single-line `pages.title` string (up to 300 characters, no custom widget).
It does not add a control to the title input itself.

The site needs a configured URL so Pi can bind a selection to that site.

## What leaves the editor

- Opening the panel sends **no draft**. On each interaction, even Discard,
  stock EmDash sends the panel’s whole read selector. Here that is only
  `title`, not translatable fields generally. The sandbox gets its definition,
  collection, entry ID, locale, base revision, invocation ID, entry version
  and authenticated caller context. Pi also uses existing schema and saved
  entry reads for checks. These reads are not field-projected by the host.
- An autosave refresh sends `panel_load`, not the form. Pi returns the
  current version and model with the same Block Kit form key and field ID,
  **no** initial value and **no** previous title. Stock EmDash 1.8.0 keeps
  the mounted input in memory. There is no remote recovery or transfer of
  words to a new tab. The first selection alone offers a preset.
- Send adds the instruction, including spaces. Only a validated Send reaches
  the model. The Worker receives the normal actor, binding,
  provider/model and request routing data. Model content is a fixed formatting
  instruction and JSON with only `title` and `instruction` (150-character
  instruction limit, 500 total serialized). No saved entry, other field,
  history, docs lookup or tools accompany the prompt. A connected provider
  may retain requests or charge for them.
- The new path writes no raw draft, prompt or suggestion to logs, task history
  or the proposal ledger. Site-local KV holds one receipt per site URL,
  editor, Page and locale, keyed by a digest. A random ID, expiry and status
  identify the request. An unsent selection also has a form ID, version,
  review flag when needed, and fingerprints for authority, revision and
  selected field/value. Tabs share the selection, not the instruction.
  Reselecting rotates the Send ID; a stale action cannot claim a newer one.
  Send conditionally replaces that selection with **pending** before dispatch.
  Only the matching pending revision can record an outcome. A reload checks
  current access and entry metadata before showing status, never an answer.
- Use **Check status** while pending. If delivery is uncertain, check your
  provider before retrying. **Acknowledge** dismisses a notice; it does not
  send anything. Discard invalidates an unsent selection or dismisses its
  suggestion. Selections expire after five minutes; Send starts a fresh
  five-minute status window. Expired records are ignored and can remain
  until replaced. Expiry does not mean the provider missed the request.
- The separate **Ask Pi about saved title** uses a saved value and requires a
  matching snapshot. **Pi Draft Patch** retains its existing static selectors,
  proposal review and native patch path. Neither is a fallback for this panel.

## Local replay

Use Node 24.22.1, locked dependencies and the matching Playwright Chromium
already installed. Run from the repository root. No live mode or provider
setup is needed for this fixture. Use a short local `TMPDIR` if the workerd
socket path would exceed the platform limit.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
bin/verify-pi quick
node --test tests/current-title.test.mjs tests/bridge-budget.test.mjs tests/ask-pi-title.test.mjs tests/selected-title.test.mjs
(cd worker && npm ci --offline --ignore-scripts --no-audit --no-fund && npm test)
(cd tests/journey && npm ci --offline --ignore-scripts --no-audit --no-fund && \
  node spring/journey.mjs && node spring/continuity.mjs && node spring/autosave.mjs)
```

The [journey](../../tests/journey/spring/journey.mjs) builds the packaged
EmDash 1.8.0 AdminApp in memory. Chromium requests go to local EmDash route
handlers with synthetic authenticated locals, not through a deployed Astro
site or login. Real Registry verification and installation use fixture
records, an in-memory bucket, SQLite and workerd. The companion transport
terminates at a deterministic `fixture/offline` function. **No real model,
provider, subscription or physical touchscreen was tested.** Provider
independence remains a separate check.

By default, masked screenshots, `result.json` and `first-publication.json` go to
`tests/journey/runs/spring/`; the [autosave regression](../../tests/journey/spring/autosave.mjs)
writes screenshots under `tests/journey/runs/spring-autosave/`. The
[continuity check](../../tests/journey/spring/continuity.mjs) writes masked
screenshots and a filtered event trace under `tests/journey/runs/spring-continuity/`.
Each accepts an alternate output directory as its first argument. Keep
these files local.
For a joint disposable replay, the optional callback to `seed(runtime,
onFirstPublication)` in [site.mjs](../../tests/journey/spring/site.mjs)
receives the exact collection, entry ID, locale and first publication revision
ID before the second publication. A separate local harness can pin that
reference then, using its own authorized project fixture in the same runtime.
The standalone callback only records the reference. The database disappears
at exit; a previous run’s IDs are not valid on another site. No project
integration or edit authority comes from this reference.

## Invocation budget and combined build

The editor route creates one 30-call bridge budget per invocation. The
Page title panel uses that budget for every interaction, including status
checks and dismissal. On a valid Send:

| Stage | Bridge calls |
| --- | ---: |
| Read settings and schema, then the versioned selection | 3 |
| Check Page, schema and settings against the editor context | 3 |
| Claim pending by conditional write, then dispatch once | 2 |
| Recheck Page, schema and settings before showing a completed answer | 3 |
| Record status against the pending revision | 1 |

Before claiming, Pi requires six calls left and reserves the last four for
the outcome. A completed Send used **12 calls**. An uncertain fetch used
**9**, including the failed fetch and the status write. No retry loop runs
on this path. Reload and replay of a current receipt took six reads each;
acknowledgment added one conditional delete.

The [boundary tests](../../tests/current-title.test.mjs) counted calls at
the synthetic host and supplied the internal handler with the same budget
already charged for unsuccessful conditional writes. With 18 prior calls,
the receipt landed on call 30. With 19, Pi refused before changing the
selection or contacting the model. An in-flight revision change or failed
recheck withheld the answer. A failed terminal write left pending in the
fixture; replay did not dispatch again. These are injected conditions, not
claims that the browser normally spends 18 calls before Send. Reserving
capacity does not guarantee storage availability or provider delivery.

Quick passed **135 tests**, the focused subset **36**, and the Worker suite
**167**. The Registry backend was **84,361 bytes** (limit 128 KiB). Each of
the three journeys verified (200) and installed (201) that fresh build in a
new synthetic store using EmDash 1.8.0, workerd and Chromium 149.0.7827.55.
The browser checks used the installed panel without budget injection.

## Observed on the synthetic Spring issue

- The Page was created before install, with `drafts` and `revisions` enabled.
  The original publication **Spring: First Light**, newer publication
  **Spring: Second Light** and private draft **Spring: Studio proof** had
  separate revisions. The fixture compares both complete publication data
  objects, the live pointer, draft revision data, editor overlay and untouched
  summary through both editors’ saves and a runtime restart.
- The first editor typed **An invitation to see Spring in the city** before
  opening the panel. Four panel loads sent zero draft snapshots. Keyboard
  selection and Send produced one offline turn. At that instant the private
  draft was still **Spring: Studio proof**; the fixture required the exact
  unsaved text and “Make this title clearer and more concise.” The response was **Spring
  in the city**. Replay made no second call. **Touch Discard**
  left the editor value unchanged. There was no patch, save or publish by Pi.
- Native autosave PUTs started about **2 seconds** after the
  two editors began filling the title. The first saved the
  editor’s text, not the suggestion. This fast control uses the preset and
  finishes the comparison before the first autosave.
- **Changing the selected value** stopped Send. Downgrading
  the fixture caller returned 403 and showed **read-only**
  and **panel unavailable**. After restoration and reload,
  a second Chromium editor used **Take over** and autosaved a different
  title. Sending the first editor’s old selection returned 409, displayed as
  **panel unavailable**. Replaying the original old
  request after restarting the runtime and workerd against the same store
  also returned 409. This last rejection was the host revision check, not
  evidence of a fresh permission check on an already-rendered suggestion.
- Exhibitions was added **after** install. Real site MCP
  `schema_list_collections`, `schema_get_collection` and `content_list`
  distinguished the collections and their IDs; a list without content scope
  was denied. A **fixture-only chooser** offered two Exhibition entries,
  Gallery cover and Poster. The Page and Gallery cover shared the slug
  `spring-issue`. This checks entry navigation only. It does not test
  choosing between two image fields on the same Exhibition.
  Explicit selection opened Gallery cover in the normal collection/ID editor.
  The general Pi panel reported the disabled collection. Neither draft panel
  mounted there. This is not a new MCP client or chooser in the plugin.

## Autosave and reload regression

In Chromium, one title edit and two summary edits triggered three native
autosaves. For each refresh the test typed into the focused input while the
real panel response was in transit, then delivered it unchanged. The same
visible DOM node, exact spaces, accented and decomposed text, emoji, focus
and mid-string caret survived all three. The panel showed the current
version without a stale title. No model call occurred until Send. The
first Send gave the offline fixture exactly the selected title and words.

A fourth save changed the title. Send stopped for review with the words
still present. Reselection captured the changed title; only a separate
Send dispatched it. A French Page, an actor switch and a new tab did not
inherit the question. Two simultaneous tab submissions for one selection
produced one turn and one answer. Across the run there were five explicit
submissions and three turns. The browser scan checked URLs, bodies and
browser-exposed headers of 124 requests in memory. Zero requests outside
explicit submissions contained question markers; no raw requests were saved.
The published data and live pointer stayed unchanged and the summary ended
at its original value.

The delayed-response run also checked a pause through autosave and touch
Discard without sending. It then exercised these four deliveries:

| 3.2-second fixture reply | Autosave during Send | Same request after autosave settled |
| --- | --- | --- |
| Success | Completion notice, out-of-date suggestion withheld | Suggestion visible; completion notice only after reload |
| Delivery uncertain | Provider warning survived the queued panel load | Same warning without a version change |

All four notices survived a full reload. While each stable turn was
pending, a second panel for the same editor reloaded and used **Check
status** by touch and then keyboard to see the outcome. Acknowledgment by
touch or keyboard returned to selection. Four explicit Sends made exactly four fixture calls;
no automatic retries. The only three saves were the editor’s title changes.
The editor value, saved title, untouched summary, live pointer and published
data were checked after each turn and reload. No patch was returned.

[Panel tests](../../tests/current-title.test.mjs) include
concurrent Send, switched actor/site, stale schema, scope, revision, value,
model and in-flight changes. Switching the selected model invalidated the
old selection; a fresh Send went to the new fixture model. Tests also cover
competing selection, failed conditional discard, stale acknowledgment and
a delayed completion after pending expiry. The title panel shows Pi’s fixed guidance on
billing and sign-in failures. If delivery is uncertain, check the provider
before sending again. The regression test also checks that partial replies
and provider diagnostics stay out of error messages and replay sends nothing.
The npm archive includes the README. Its walkthrough link points to this
file on GitHub because the proof directory is excluded from the package.

## Why no Apply

In EmDash 1.8.0, `plugins/http-route-dispatch.ts` and `plugins/editor-draft.ts`
validate editor requests against permissions, the canonical entry and field
schema. Pi checks the host snapshot’s base against the current row using
1.8.0’s `encodeRev` format even when room dispatch relaxes that check.
The plugin checks site, actor, role, settings revision, collection slug,
entry ID, locale, field, author and publication identity. A newer version
can pass **before** dispatch only when the fresh authorized snapshot has
the exact selected definition and value. A saved row can contain the live
title, so it is not a substitute for this snapshot. After dispatch any
observed revision change withholds the answer.

The sandbox schema projection lacks the immutable collection ID. The host supplies a request-time actor, not a live permission callback.
Pi cannot re-read unsaved edits after dispatch or learn about a denied
request that never reached it. The output is labeled **at Send**.

In the packaged admin’s `ContentEditor.tsx`, `editorDraftResponseIsCurrent`
and `applyEditorDraftPatch` use the local receipt, generation/revision and
field definitions (or room capture). The final native preview click does not
round-trip to the plugin for a fresh, atomic authorization and value check.
A different editor could save or rights could change between preview and
that click. We tested takeover **before Send**, not a safe Apply race. There
is no Apply or patch selector on this panel and no claim of conditional
application. Existing proposal controls are not evidence to the contrary.

## Preview shortcut experiment only

After the baseline, [preview.mjs](../../tests/journey/spring/preview.mjs)
used a native `createEditable` field annotation in a disposable renderer.
Right-click, Shift+F10 and a touch button each triggered fresh authorized
schema and saved-entry resolution. Missing fields, another collection and a
restricted actor were refused. No displayed text was scraped or sent.
`data-emdash-ref` is a hint, not a current draft, locale or authorization.
We found no stock preview-to-sandbox event to focus a specific editor panel
and deliver a fresh, user-selected draft field. The experiment stops at
editor guidance; it does not install a preview shortcut.
