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

test("only an omitted provider defaults to the legacy Codex row", async t => {
  const { agent, db } = createAgent(t);
  assert.equal((await store(agent, { credential: { access: "original" }, writtenAt: 1 })).status, 200);
  for (const providerId of ["", "  ", null, false, 7, {}]) {
    assert.equal((await store(agent, { providerId, writtenAt: 2 })).status, 400);
  }
  const rows = db.prepare("SELECT provider_id, credential_json FROM subscription_auth").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider_id, "openai-codex");
  assert.deepEqual(JSON.parse(rows[0].credential_json), { access: "original" });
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

test("only a configured authenticated writer can send a credential version", async () => {
  const { default: worker } = await import("../worker/src/index.ts");
  let calls = 0;
  const namespace = {
    idFromName: name => name,
    get: () => ({ fetch: async () => { calls++; return Response.json({ ok: true }); } }),
  };
  const send = (configured, presented) => worker.fetch(new Request("https://worker.test/auth/store", {
    method: "POST",
    headers: presented ? { authorization: "Bearer " + presented } : {},
    body: JSON.stringify({ writtenAt: 42 }),
  }), { PI_WORKER_TOKEN: configured, PI_AGENT: namespace });
  assert.equal((await send(undefined, undefined)).status, 401);
  assert.equal((await send("example", "other")).status, 401);
  assert.equal(calls, 0);
  assert.equal((await send("example", "example")).status, 200);
  assert.equal(calls, 1);
});

test("a far future timestamp cannot prevent the next credential copy", async t => {
  const { agent } = createAgent(t);
  assert.equal((await store(agent, { writtenAt: Number.MAX_SAFE_INTEGER })).status, 400);
  assert.equal((await store(agent, { writtenAt: Date.now() })).status, 200);
});
