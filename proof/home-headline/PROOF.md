# Home headline across devices

## Scope

We used EmDash 1.8.0 with disposable SQLite and its actual local Registry
verification, install and workerd route handlers. Registry records and plugin
settings were synthetic. The test loaded Workspace and Canvas as trusted host
modules. Only Pi ran inside the Registry sandbox. Two Chromium contexts
represented a 390-pixel phone and a 1366-pixel laptop.

The live test routed one synthetic headline through the installed plugin
to Pi CLI 1.11.0 with tools, extensions, MCP and session saving disabled.
The test transport replaced the remote companion service. It checked the
actor, binding, personal scope, model and prompt before launching Pi.
No deployed Worker, production store, physical phone, signed distribution
or real merchant onboarding was tested.

## Results

- The plugin and companion suites passed 75 and 34 tests respectively.
  The Registry backend measured 45,047 bytes against a 131,072-byte limit.
- The live run after the provider error repair observed `openai-codex/gpt-6.3-astra` and one completed
  reply, “Come on in and find what you need for everyday life”. The human review
  created no draft. After the test disconnected Pi, the same suggestion
  was available for comparison and preview without retyping.
- Saving wrote only the keyed headline. Repeating a failed project link
  opened the original saved revision on the laptop without a second save.
  Both contexts resolved `01MATW7RSB5S7MADP0KB693RBR`. The page title
  and published revision stayed unchanged.
- The tests also checked revoked permissions, stale selections, concurrent
  reviews, a blocked save with native co-editing, removal of the card and
  project link, and an independent manual draft. The first draft remained
  readable as history.
- Regression tests covered sign-in, billing, model access, rate limits,
  truncated text and disconnected providers. A lost reply preserved the
  duplicate-delivery warning. No failed request created a proposal or
  triggered an automatic retry. Only fixed, safe guidance reached the host.

## Reproduce

Use Node 24.22 and local checkouts of
[Workspace](https://github.com/dinkuskit/workspace/commit/fa91ae7576f8440df69efbfafea41aacdeacf05f),
[Canvas](https://github.com/dinkuskit/canvas/commit/0d219358145ae514e33019f244107c109d3517b7)
and the [starter](https://github.com/dinkuskit/template-store/commit/afa24fa6604f7e98beb13bff6bd58246b9a2f301)
at those revisions. Install the dependencies for each application with a
lockfile. Run from the Pi root with those directories alongside it.

```sh
npm ci --ignore-scripts
(cd worker && npm ci --ignore-scripts)
bin/verify-pi full
cd tests/journey
npm ci --ignore-scripts
npx playwright install chromium
node journey.mjs ../../../canvas ../../../workspace ../../../template-store
```

The default run uses a fixed response. To request one real reply, explicitly
append `--live-pi` to the last command on a machine already signed into
Pi with a suitable Codex subscription. This consumes model quota. There is
no alternative provider fallback. The fixture accepts only the pinned
public starter prompt. It writes screenshots and a result file locally
under `tests/journey/runs/`. Inspect the returned model, saved revision,
laptop reference and live revision there.
