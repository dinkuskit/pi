# Pi rename compatibility

Head: `e3021663f7c4eec61f53cde53ba74265fa5cbfa1`
Base: `b8cb9a0ab66615b2100e4404bf1b263c7bdd30ce`

## What survived the rename

Using Wrangler's local builds and Miniflare with persistent SQLite, the
original Worker saved a synthetic provider and a turn named `before`.
Running the new code against the original Worker identity returned that
provider and accepted a second turn named `after`. Starting the same code
under the new Worker name returned zero providers. Reopening the original
still returned the provider. A read-only query of the two stores found
both turn IDs in the original and none in the new one. See [the restart
test](restart.mjs). No real credentials or remote deployment were used.

The six tests in the quick suite passed. The [admin test](../../tests/admin.test.mjs)
submits the original endpoint to a clean plugin settings fixture, then
reloads the saved settings in a second host instance. The [SQLite test](../../tests/worker-compatibility.test.mjs)
checks the old row contents and that a subsequent write leaves them intact.

These checks cover the handlers and local storage. They do not simulate
an automatic transfer between plugin IDs or a hosted migration. Keep the
original Worker and follow the [reconnection steps](../../README.md#reconnecting-an-experimental-installation).

## Reproduction

Use Node 24 with the base commit available locally. Run from the repository root.

```sh
set -eu
npm ci --ignore-scripts --no-audit --no-fund
bin/verify-pi quick
out=$(mktemp -d)
mkdir -p "$out/pi-worker-before/src"
base=b8cb9a0ab66615b2100e4404bf1b263c7bdd30ce
for file in src/index.ts wrangler.jsonc; do
  git show "$base:worker/$file" > "$out/pi-worker-before/$file"
done
cd worker
npm ci --ignore-scripts --no-audit --no-fund
node_modules/.bin/wrangler deploy --dry-run --config "$out/pi-worker-before/wrangler.jsonc" --outdir "$out/built-old"
node_modules/.bin/wrangler deploy --dry-run --outdir "$out/built-new"
node --input-type=module - "$out" < ../proof/pi-rename/restart.mjs
```
