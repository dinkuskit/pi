# Change this… · Page title

This is a **suggestion**, not an edit. In the editor sidebar for a saved
Page, choose **Use current title**, review the snapshot and edit the
instruction, then **Send**. Discard dismisses the result; it does not undo
your typing. A new selection replaces your previous one, even in another
tab. The panel needs an editor with a model selected, Pages enabled and
site authority set to propose with approval. It accepts a nonblank,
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
- Send adds the instruction. The Worker receives the normal actor, binding,
  provider/model and request routing data. Model content is a fixed formatting
  instruction and JSON with only `title` and `instruction` (150-character
  instruction limit, 500 total serialized). No saved entry, other field,
  history, docs lookup or tools accompany the prompt. A connected provider
  may retain requests or charge for them.
- The new path writes no raw draft, prompt or suggestion to logs, task history
  or the proposal ledger. It keeps one random selection ID, digest and expiry
  per editor in site-local KV. Send conditionally deletes the exact receipt
  before dispatch. A selection expires after five minutes; an expired record
  can remain until replaced. Discard before Send invalidates that selection.
- The separate **Ask Pi about saved title** uses a saved value and requires a
  matching snapshot. **Pi Draft Patch** retains its existing static selectors,
  proposal review and native patch path. Neither is a fallback for this panel.

## Local replay

Use Node 24.22.1, locked dependencies and the matching Playwright Chromium
already installed. Run from the repository root. No live mode or provider
setup is needed for this fixture.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
bin/verify-pi quick
(cd tests/journey && npm ci --offline --ignore-scripts --no-audit --no-fund && node spring/journey.mjs)
(cd worker && npm ci --offline --ignore-scripts --no-audit --no-fund && node --test tests/tool-discovery.test.mjs tests/tool-execution.test.mjs)
node tests/journey/tool-confirmation/journey.mjs
```

The [journey](../../tests/journey/spring/journey.mjs) builds the packaged
EmDash 1.8.0 AdminApp in memory. Chromium requests go to local EmDash route
handlers with synthetic authenticated locals, not through a deployed Astro
site or login. Real Registry verification and installation use fixture
records, an in-memory bucket, SQLite and workerd. The companion transport
terminates at a deterministic `fixture/offline` function. **No real model,
provider, subscription or physical touchscreen was tested.** Provider
independence remains a separate check.

Full masked screenshots, `result.json` and `first-publication.json` go to
`tests/journey/runs/spring/`. Keep the synthetic screenshots local.
For a joint disposable replay, the optional callback to `seed(runtime,
onFirstPublication)` in [site.mjs](../../tests/journey/spring/site.mjs)
receives the exact collection, entry ID, locale and first publication revision
ID before the second publication. A separate local harness can pin that
reference then, using its own authorized project fixture in the same runtime.
The standalone callback only records the reference. The database disappears
at exit; a previous run’s IDs are not valid on another site. No project
integration or edit authority comes from this reference.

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
  unsaved text and “Shorten this for the cover”. The response was **Spring
  in the city**. Replay made no second call. **Touch Discard**
  left the editor value unchanged. There was no patch, save or publish by Pi.
- Native autosave PUTs started about **2,024 ms** and **2,014 ms** after the
  two editors began filling the title, respectively. The first saved the
  editor’s text, not the suggestion. EmDash’s 2,000 ms debounce and version
  refresh are active: a slow user or turn can lose the form or comparison.
  The test uses the preset and completes the unsaved comparison before the
  first autosave. Re-select after a refresh; the panel does not distinguish
  already-autosaved text from text still in the browser.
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

Quick passed 110 tests (72,950-byte backend). The independent discovery and
execution suites passed 76 tests; the owner-confirmation browser journey
passed ten cases. [Panel tests](../../tests/current-title.test.mjs) include
concurrent Send, switched actor/site, stale schema, scope, revision, value,
model and in-flight changes. The title panel shows Pi’s fixed guidance on
billing and sign-in failures. If delivery is uncertain, check the provider
before sending again. The regression test also checks that partial replies
and provider diagnostics stay out of error messages and replay sends nothing.
The npm archive includes the README. Its walkthrough link points to this
file on GitHub because the proof directory is excluded from the package.

## Why no Apply

In EmDash 1.8.0, `plugins/http-route-dispatch.ts` and `plugins/editor-draft.ts`
validate editor requests against permissions, the canonical entry and field
schema. Base revision checks are relaxed for open collaboration rooms. The
plugin compares the host identity, site, actor, settings revision, collection
slug, entry ID, locale, version, revision pointers, field definition and exact
selected value. The sandbox schema projection lacks the immutable collection
ID. The host supplies a request-time actor, not a live permission callback.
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
