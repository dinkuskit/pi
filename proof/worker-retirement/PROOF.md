# Pi Worker route retirement

Tested locally with Node 24.22.0 against base `0daaa93716c825e5c1f0b8c0227c4c9440659e58`.
All records and provider responses were synthetic.

- The [bundled Worker test](../../worker/tests/native.test.mjs) failed on the original Worker when an authenticated request to `/auth/status` returned 200. The revised Worker returns 404 for all three retired paths and requires authentication even for health checks.
- [Routing tests](../../tests/worker-state.test.mjs) check invalid configuration and rejected requests before object access. Authorized chat and enabled reads reach the original object. Disabled reads remain unavailable.
- [SQLite tests](../../tests/worker-compatibility.test.mjs) reopen both original and versioned layouts and compare the schema and rows. A separate local Miniflare replay preserved a synthetic turn and provider record through two starts of the new bundle with `POST /pi` list requests.

## Reproduce

Install locked dependencies with `npm ci --ignore-scripts` at the root and in `worker/`.
Run `bin/verify-pi full` from the root. All 107 root tests and 167 Worker tests passed.
From `worker/`, `node_modules/.bin/wrangler deploy --dry-run --outdir <temporary-directory>`
also built the bundle. No deployment or live provider call was required.
