# Pi npm 0.1.0 installation check

Local package check on Node 24.22.0 and npm 11.19.1, based on `193841ba2c0b1a698cd72feb746d70a22d967ae9`.
The package targets public npm distribution. The commands below only build and test a local archive.

## Replay

Use a fresh checkout with Node from `.nvmrc`. Run the following from the repository root.
The install uses a new consumer directory outside the checkout and no development dependencies.

```sh
set -eu
npm ci --ignore-scripts --no-audit --no-fund
preview=$(mktemp -d)
npm pack --pack-destination "$preview"
cp proof/npm-preview/consumer.mjs "$preview/"
cd "$preview"
printf '%s\n' '{"name":"local-consumer","type":"module","private":true}' > package.json
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-pi-0.1.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 13 files including the README, license and package metadata.
The [package test](../../tests/package.test.mjs) checks the npm file list.
The 0.1.0 tarball's SHA-256 was `51a823b894e0caf47665281d0bb87d4f0557f9c9c3ffbbcb4e53749878c4d8dd`.

The clean source export started without `dist/`. Packing generated the plugin descriptor, sandbox, declarations and manifest. The consumer checked the descriptor, three permissioned POST routes, host exports and a rejected stale proposal. The host import loaded both JSON dependencies. The npm package excludes the companion Worker and Registry archive. The separately built sandbox backend was 46,445 bytes, below the 128 KiB limit.

`bin/verify-pi full` passed 80 plugin and 34 Worker tests. The companion Worker dry run built locally. TLC checked 3,228 distinct proposal states. No provider call, deployed Worker or Registry listing was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

The clean install reported transitive deprecations including Oslo packages and Arctic. Review these with the host dependency versions before release.

The local `npm stage publish ./dinkuskit-pi-0.1.0.tgz --access public --dry-run` check also passed. This verifies local package preparation only. It sends no archive to npm and gives no indication of account access or release status.
