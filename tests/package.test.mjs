import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import pkg from "../package.json" with { type: "json" };

test("npm packs all public entries and only their runtime files", () => {
  // npm test has already built the plugin. Do not start a second build.
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    encoding: "utf8",
  }));
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  assert.equal(pkg.publishConfig.access, "public");
  assert.notEqual(pkg.private, true);
  const entries = Object.values(pkg.exports).flatMap(entry =>
    typeof entry === "string" ? [entry] : Object.values(entry),
  );
  const expected = [
    "package.json", "LICENSE", "README.md",
    ...entries.map(path => path.slice(2)),
    "dist/plugin.d.mts", "dist/manifest.json", "emdash-plugin.jsonc",
    "host/headlines.mjs", "host/turn-messages.json", "host/section-fields.json",
  ];
  assert.deepEqual(pack.files.map(file => file.path).sort(), expected.sort());
});
