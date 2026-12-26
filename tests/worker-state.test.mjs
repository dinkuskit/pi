import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { EmDashPiDurableAgent } from "../worker/src/index.ts";

function createAgent(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = {
    exec(query, ...args) {
      if (query.trimStart().startsWith("CREATE")) return db.exec(query);
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  return { agent: new EmDashPiDurableAgent({ storage: { sql } }, {}), db };
}

async function store(agent, body) {
  return agent.fetch(
    new Request("https://worker.test/auth/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("rejects a stale credential write and keeps the newer stored credential", async t => {
  const { agent, db } = createAgent(t);
  const first = await store(agent, {
    providerId: "openai-codex",
    authType: "oauth",
    credential: { access: "newer" },
    writtenAt: 20,
  });
  assert.equal(first.status, 200);
  const stale = await store(agent, {
    providerId: "openai-codex",
    authType: "oauth",
    credential: { access: "older" },
    writtenAt: 10,
  });
  assert.equal(stale.status, 409);
  const body = await stale.json();
  assert.equal(body.error, "STALE_CREDENTIAL");
  const row = db.prepare("SELECT credential_json FROM subscription_auth WHERE provider_id = ?").get("openai-codex");
  assert.deepEqual(JSON.parse(row.credential_json), { access: "newer" });
});

test("returns a client error for an unreadable auth body instead of throwing", async t => {
  const { agent } = createAgent(t);
  const response = await agent.fetch(
    new Request("https://worker.test/auth/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    }),
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "INVALID_BODY");
});

test("returns a client error for an unreadable turn body instead of throwing", async t => {
  const { agent } = createAgent(t);
  const response = await agent.fetch(
    new Request("https://worker.test/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    }),
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "INVALID_BODY");
});

test("legacy clients can still replace unversioned data and invalid versions are refused", async t => {
  const { agent, db } = createAgent(t);
  for (const access of ["before", "after"]) {
    assert.equal((await store(agent, { credential: { access } })).status, 200);
  }
  for (const writtenAt of [null, -1, 1.5, "invalid", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await store(agent, { writtenAt })).status, 400);
  }
  const row = db.prepare("SELECT credential_json FROM subscription_auth").get();
  assert.deepEqual(JSON.parse(row.credential_json), { access: "after" });
});
