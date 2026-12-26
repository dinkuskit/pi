import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { globSync, readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2],
  data = mkdtempSync(join(root, "state-"));
const old = JSON.parse(readFileSync(join(root, "pi-worker-before/wrangler.jsonc")));
const next = JSON.parse(readFileSync("wrangler.jsonc"));
assert.deepEqual(next.durable_objects, old.durable_objects);
assert.deepEqual(next.migrations, old.migrations);
async function run(config, version, namespace, expected, turn) {
  const b = config.durable_objects.bindings[0];
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: namespace,
      script: readFileSync(join(root, "built-" + version, "index.js"), "utf8"),
      modules: true,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags ?? [],
      durableObjects: { [b.name]: { className: b.class_name, useSQLite: true } },
    }),
    resourcePersistencePath: data,
  });
  try {
    const call = async (path, body) => {
      const resp = await mf.dispatchFetch(
        "https://example.test" + path,
        body ? { method: "POST", body: JSON.stringify(body) } : {},
      );
      assert.equal(resp.status, 200);
      return resp.json();
    };
    assert.equal((await call("/")).service, config.name);
    if (version === "old")
      await call("/auth/store", { providerId: "synthetic", authType: "fixture", credential: {} });
    const status = await call("/auth/status");
    assert.equal(status.authenticated, expected);
    assert.deepEqual(
      status.providers.map((p) => p.provider_id),
      expected ? ["synthetic"] : [],
    );
    if (turn) assert.equal((await call("/turn", { turnId: turn, prompt: "fixture" })).turnId, turn);
    console.log(
      version,
      namespace,
      "provider rows",
      status.providers.length,
      "turn",
      turn ?? "read only",
    );
  } finally {
    await mf.dispose();
  }
}
await run(old, "old", old.name, true, "before");
await run(next, "new", old.name, true, "after");
await run(next, "new", next.name, false, null);
await run(next, "new", old.name, true, null);
const turnSets = [];
for (const file of globSync("**/*.sqlite", { cwd: data })) {
  const db = new DatabaseSync(join(data, file), { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turns'").get())
      turnSets.push(
        db
          .prepare("SELECT turn_id FROM turns ORDER BY turn_id")
          .all()
          .map((row) => row.turn_id),
      );
  } finally {
    db.close();
  }
}
assert.deepEqual(turnSets.sort(), [[], ["after", "before"]]);
console.log("Persisted turns", turnSets);
