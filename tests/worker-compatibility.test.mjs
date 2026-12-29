import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EmDashPiDurableAgent } from "../worker/src/index.ts";

test("the Durable Object binding, class and migration are unchanged", () => {
  const config = JSON.parse(readFileSync(new URL("../worker/wrangler.jsonc", import.meta.url)));
  assert.deepEqual(config.durable_objects.bindings, [
    { name: "PI_AGENT", class_name: "EmDashPiDurableAgent" },
  ]);
  assert.deepEqual(config.migrations, [{ tag: "v1", new_sqlite_classes: ["EmDashPiDurableAgent"] }]);
});

// Freeze both layouts that earlier Workers created: the original (071306e2)
// and the later one with a credential version. All rows are synthetic.
for (const { layout, column, value } of [
  { layout: "original", column: "", value: "" },
  { layout: "versioned", column: ", written_at INTEGER NOT NULL DEFAULT 0", value: ", 10" },
]) {
  test(`repeatedly reopening an object with the ${layout} layout leaves its data unchanged`, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`
      CREATE TABLE turns (
        turn_id TEXT PRIMARY KEY, model TEXT NOT NULL, prompt TEXT NOT NULL,
        status TEXT NOT NULL, steer_note TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE subscription_auth (
        provider_id TEXT PRIMARY KEY, auth_type TEXT NOT NULL,
        credential_json TEXT NOT NULL, updated_at TEXT NOT NULL${column}
      );
      INSERT INTO turns VALUES ('old', 'sample', 'original', 'running', 'keep', '2026-01-01');
      INSERT INTO subscription_auth VALUES ('sample', 'oauth', '{"example":true}', '2026-01-01'${value});
    `);
    const snapshot = () => [
      db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
      db.prepare("SELECT * FROM turns").all(),
      db.prepare("SELECT * FROM subscription_auth").all(),
    ];
    const before = snapshot();
    const sql = {
      exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    };
    for (let reopen = 0; reopen < 2; reopen++) {
      const object = new EmDashPiDurableAgent({ storage: { sql } }, {});
      for (const path of ["/turn", "/auth/store"]) {
        const response = await object.fetch(new Request(`https://example.test${path}`, {
          method: "POST",
          body: JSON.stringify({ turnId: "old", prompt: "replace", providerId: "sample", credential: {}, writtenAt: 20 }),
        }));
        assert.equal(response.status, 404);
      }
      assert.deepEqual(snapshot(), before);
    }
  });
}
