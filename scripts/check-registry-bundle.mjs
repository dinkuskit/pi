import { bundlePlugin } from "@emdash-cms/plugin-cli";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

const REGISTRY_FILE_LIMIT_BYTES = 128 * 1024;
const directory = resolve(".tmp/registry-bundle");
await rm(directory, { recursive: true, force: true });
const extracted = resolve(directory, "extracted");
await mkdir(extracted, { recursive: true });
const artifact = await bundlePlugin({ dir: resolve("."), outDir: resolve(directory, "build") });
execFileSync("tar", ["-xf", artifact.tarballPath, "-C", extracted]);
const backend = await readFile(resolve(extracted, "backend.js"));
assert.ok(backend.byteLength < REGISTRY_FILE_LIMIT_BYTES, "Registry backend must be under 128 KiB");
const manifest = JSON.parse(await readFile(resolve(extracted, "manifest.json"), "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
assert.equal(manifest.version, pkg.version, "Registry bundle must match the npm version");
const hostVersion = "1.8.0";
for (const name of ["emdash", "@emdash-cms/cloudflare"]) {
  const installed = JSON.parse(await readFile(resolve("node_modules", name, "package.json"), "utf8"));
  assert.equal(pkg.peerDependencies[name], hostVersion, `host requirement for ${name}`);
  assert.equal(installed.version, hostVersion, `tested version of ${name}`);
}
// The CLI puts environment requirements on the release record, outside the tarball.
const config = JSON.parse(await readFile("emdash-plugin.jsonc", "utf8"));
assert.equal(config.release?.requires?.["env:emdash"], hostVersion, "registry host requirement");
if (manifest.id !== "dinkus-pi") {
  throw new Error(`unexpected plugin id ${manifest.id}`);
}
if (manifest.routes.some(route => route.public)) {
  throw new Error("the DinkusKit Pi plugin must not expose unauthenticated public routes by default");
}
console.log([
  "registry_bundle=pass",
  `backend_bytes=${backend.byteLength}`,
  `headroom_bytes=${REGISTRY_FILE_LIMIT_BYTES - backend.byteLength}`,
  `backend_sha256=${createHash("sha256").update(backend).digest("hex")}`,
  `capabilities=${manifest.capabilities.join(",")}`,
].join(" "));
