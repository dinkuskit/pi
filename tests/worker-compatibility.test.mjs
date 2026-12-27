import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker, { EmDashPiDurableAgent } from "../worker/src/index.ts";

// Freeze the pre-rename SQLite layout (071306e2). Starting with the current
// constructor would also pass when an upgrade needs a missing column.
test("reopening the original object preserves turns and provider status", async t => {
  const config = JSON.parse(readFileSync(new URL("../worker/wrangler.jsonc", import.meta.url)));
  assert.deepEqual(config.durable_objects.bindings, [
    { name: "PI_AGENT", class_name: "EmDashPiDurableAgent" },
  ]);
  assert.deepEqual(config.migrations, [{ tag: "v1", new_sqlite_classes: ["EmDashPiDurableAgent"] }]);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE turns (
      turn_id TEXT PRIMARY KEY, model TEXT NOT NULL, prompt TEXT NOT NULL,
      status TEXT NOT NULL, steer_note TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE subscription_auth (
      provider_id TEXT PRIMARY KEY, auth_type TEXT NOT NULL,
      credential_json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO turns VALUES ('old', 'sample', 'original', 'running', 'keep', '2026-01-01');
    INSERT INTO subscription_auth VALUES ('sample', 'oauth', '{}', '2026-01-01');
  `);
  const snapshot = () => [
    db.prepare("SELECT * FROM turns WHERE turn_id = 'old'").get(),
    db.prepare("SELECT provider_id, auth_type, credential_json, updated_at FROM subscription_auth").all(),
  ];
  const before = snapshot();
  const sql = {
    exec(query, ...args) {
      if (query.trimStart().startsWith("CREATE")) return db.exec(query);
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const env = {
    PI_AGENT: {
      idFromName: name => name,
      get(name) {
        assert.equal(name, "default");
        return new EmDashPiDurableAgent({ storage: { sql } }, env);
      },
    },
  };
  const status = await worker.fetch(new Request("https://example.test/auth/status"), env);
  assert.deepEqual(await status.json(), {
    ok: true,
    authenticated: true,
    providers: [{ provider_id: "sample", auth_type: "oauth", updated_at: "2026-01-01" }],
  });
  const next = await worker.fetch(new Request("https://example.test/turn", {
    method: "POST",
    body: JSON.stringify({ turnId: "new", prompt: "continue" }),
  }), env);
  assert.equal((await next.json()).turnId, "new");
  assert.equal(db.prepare("SELECT prompt FROM turns WHERE turn_id = 'new'").get().prompt, "continue");
  assert.deepEqual(snapshot(), before);
  assert.equal(db.prepare("SELECT written_at FROM subscription_auth").get().written_at, 0);

  const update = writtenAt => worker.fetch(new Request("https://example.test/auth/store", {
    method: "POST",
    headers: { authorization: "Bearer example" },
    body: JSON.stringify({ providerId: "sample", credential: { example: writtenAt }, writtenAt }),
  }), { ...env, PI_WORKER_TOKEN: "example" });
  assert.equal((await update(10)).status, 200);
  for (const version of [9, 10, undefined]) assert.equal((await update(version)).status, 409);
  const latest = db.prepare("SELECT written_at, credential_json FROM subscription_auth").get();
  assert.equal(latest.written_at, 10);
  assert.deepEqual(JSON.parse(latest.credential_json), { example: 10 });
});
