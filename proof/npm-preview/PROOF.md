# Pi npm preview

Local package check on Node 24.22.0 and npm 11.19.1, based on `0db8b8ae9c5d212130d653e181d08d5052799dae`.
The package version is `0.0.0` and the publish guard remains enabled.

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
npm install --ignore-scripts --omit=dev --no-audit --no-fund ./dinkuskit-pi-0.0.0.tgz
npm ls --omit=dev --all
node consumer.mjs
```

## Evidence

The [consumer](consumer.mjs) passed and npm reported a complete runtime dependency tree.
The tarball contained 13 files including the README, license and package metadata.
The [package test](../../tests/package.test.mjs) checks the npm file list.
The preview tarball's SHA-256 was `1186b53c80199e53c2ad240f706797fd10031ac70f2f89ab478088cf3da570d8`.

The clean source export started without `dist/`. Packing generated the plugin descriptor, sandbox, declarations and manifest. The consumer checked the descriptor, three permissioned POST routes, host exports and a rejected stale proposal. The host import loaded both JSON dependencies. The npm package excludes the companion Worker and Registry archive. The separately built sandbox backend was 46,445 bytes, below the 128 KiB limit.

`bin/verify-pi full` passed 80 plugin and 34 Worker tests. The companion Worker dry run built locally. TLC checked 3,228 distinct proposal states. No provider call, deployed Worker or Registry listing was tested. Workflow linting passed with actionlint 1.7.12 and the models used the CI checksum for TLC 1.7.4.

The clean install reported transitive deprecations including Oslo packages and Arctic. Review these with the host dependency versions before release.

This check covers the local tarball. It does not publish to npm or reserve a package name.
