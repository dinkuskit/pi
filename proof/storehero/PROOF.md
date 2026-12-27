# A proposal for one native headline

The [journey](../../tests/journey/journey.mjs) uses the actual starter seed
and Astro renderer, EmDash 1.8.0 on a disposable SQLite database, the Pi
sandbox bundle in workerd and separate phone-sized and laptop Chromium
contexts. Workspace and Canvas run as trusted host modules. The Registry
records, project membership and merchant data are local fixtures.

## Reproduce

Use Node 24.22.0 and sibling checkouts of the following sources, with
their locked dependencies installed.

- [Canvas](https://github.com/dinkuskit/canvas/commit/fdfb1d83f795c26d90b64e103d0d8c3f3e817744)
- [Workspace](https://github.com/dinkuskit/workspace/commit/6578c85dac30dddb0061e804aecd795361c02eb6)
- [Template Store](https://github.com/dinkuskit/template-store/commit/4514313ecb46e8243901b163b6cc2aadcef4eaa5)
- [Original starter](https://github.com/dinkuskit/template-store/commit/afa24fa6604f7e98beb13bff6bd58246b9a2f301) in a separate directory called original-starter

From this repository at the PR revision, run

```sh
npm ci --ignore-scripts
(cd worker && npm ci --ignore-scripts)
bin/verify-pi full
cd tests/journey
npm ci --ignore-scripts
npx playwright install chromium
node journey.mjs ../../../canvas ../../../workspace ../../../original-starter
node journey.mjs ../../../canvas ../../../workspace ../../../template-store
```

These commands use a fixed response. The original starter lacks a block
marker, so its fixture supplies the known legacy wrapper. The StoreHero
test requires the renderer to supply its own key. Each run writes browser
screenshots and a result file under `tests/journey/runs/`.

## Observations

- All 77 plugin tests and 34 Worker tests passed. The backend was 45,047
  bytes. The [identity tests](../../tests/headlines.test.mjs) rejected a
  different block with identical text, partial metadata, unsupported
  versions and attempts to reuse a legacy proposal for StoreHero.
- Both starter generations completed the fixture journey. An additional
  opt-in run with `--live-pi` on the new starter used Pi CLI 1.11.0 and a
  personal subscription. It consumes model quota. The local test transport
  permits only the fixed public prompt and disables tools, context files,
  extensions and MCP. The plugin made one request. Pi reported
  `openai-codex/gpt-6.3-astra` and returned “Make yourself at home and find
  what you need”.
- The selected `store_hero` v1 key was `starter-store-hero`. Approval kept
  the page unchanged. After disconnecting Pi, a human compared two options,
  previewed the attributed one and explicitly saved it. A full revision
  comparison found only its nested headline changed. Retrying a failed link
  opened the same saved Design on the laptop, revision
  `01MAW1TNF986A0GNXRV5TZCD9Q`.
- Revoked access, an outdated option and a save with native co-editing
  enabled were refused. Removing the card and project link preserved the
  proposal. A later manual edit with Canvas alone made the first saved
  revision read-only history. The public revision and title never changed.

The room guard here uses an enabled flag. This test does not measure
network collaboration, test a physical phone, install a public listing,
deploy the companion Worker or edit a real store.
