import assert from "node:assert/strict";
import test from "node:test";
import worker, { EmDashPiDurableAgent } from "../worker/src/index.ts";

const TOKEN = "example";
const AUTHORIZED = `Bearer ${TOKEN}`;
const UNAVAILABLE = [
  ["POST", "/turn"],
  ["POST", "/auth/store"],
  ["GET", "/auth/status"],
  ["GET", "/"],
  ["POST", "/"],
  ["GET", "/unknown"],
  ["GET", "/turn"],
  ["GET", "/auth/store"],
  ["POST", "/auth/status"],
  ["GET", "/pi/"],
  ["GET", "/health/"],
  ["POST", "/durable/read-task/extra"],
];
const ACTIVE = [
  ["GET", "/health"],
  ["POST", "/pi"],
  ["POST", "/durable/read-task"],
];

function send(env, method, path, authorization) {
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers: authorization === undefined ? {} : { authorization },
    ...(method === "POST" ? { body: "{}" } : {}),
  }), env);
}

// Any use of the Durable Object binding fails the test.
function withoutObject(settings = {}) {
  return {
    PI_WORKER_TOKEN: TOKEN,
    PI_DURABLE_READ_TASK_ENABLED: "true",
    ...settings,
    get PI_AGENT() { return assert.fail("Durable Object must not be used"); },
  };
}

async function assertUnauthorized(response, label) {
  assert.equal(response.status, 401, label);
  assert.equal(response.headers.get("cache-control"), "no-store", label);
  assert.equal(response.headers.get("www-authenticate"), "Bearer", label);
  assert.deepEqual(await response.json(), { ok: false, error: "UNAUTHORIZED" }, label);
}

test("every route refuses an unusable configured token before object access", async () => {
  for (const configured of [undefined, 123, "", " ", "\t\n", " example", "example ", "example\n", "default", " default "]) {
    const env = withoutObject({ PI_WORKER_TOKEN: configured });
    for (const [method, path] of [...ACTIVE, ...UNAVAILABLE]) {
      for (const presented of [undefined, "Bearer", AUTHORIZED, `Bearer ${configured}`]) {
        const label = JSON.stringify({ configured, method, path, presented });
        await assertUnauthorized(await send(env, method, path, presented), label);
      }
    }
  }
});

test("every route refuses a missing, wrong or malformed bearer before object access", async () => {
  const env = withoutObject();
  for (const [method, path] of [...ACTIVE, ...UNAVAILABLE]) {
    for (const presented of [
      undefined, "", "Bearer", TOKEN, "Basic example", "Bearer other", "Bearer exampl", "Bearer examples",
      "Bearer EXAMPLE", "Bearer  example", "Bearer\texample", "Bearer example extra", "Bearer example, Bearer example",
    ]) {
      const label = JSON.stringify({ method, path, presented });
      await assertUnauthorized(await send(env, method, path, presented), label);
    }
  }
});

test("authenticated health answers GET without a Durable Object", async () => {
  const env = withoutObject();
  const response = await send(env, "GET", "/health", AUTHORIZED);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "dinkus-pi-worker" });
  assert.equal((await send(env, "POST", "/health", AUTHORIZED)).status, 405);
});

test("authenticated retired and unknown routes are 404 without a Durable Object", async () => {
  const env = withoutObject();
  for (const [method, path] of UNAVAILABLE) {
    const response = await send(env, method, path, AUTHORIZED);
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ok: false, error: "NOT_FOUND" });
  }
});

test("the durable read stays off unless explicitly enabled", async () => {
  for (const enabled of [undefined, "", "false", "TRUE", "1"]) {
    const env = withoutObject({ PI_DURABLE_READ_TASK_ENABLED: enabled });
    const response = await send(env, "POST", "/durable/read-task", AUTHORIZED);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ok: false, error: "DISABLED" });
  }
});

test("authenticated active routes forward the original request to the default object", async () => {
  const forwarded = [];
  const env = {
    PI_WORKER_TOKEN: TOKEN,
    PI_DURABLE_READ_TASK_ENABLED: "true",
    PI_AGENT: {
      idFromName: name => `id:${name}`,
      get: id => ({
        fetch: async request => {
          forwarded.push([id, request.method, new URL(request.url).pathname, await request.text()]);
          return Response.json({ ok: true, forwarded: true }, { status: 202 });
        },
      }),
    },
  };
  for (const path of ["/pi", "/durable/read-task"]) {
    const response = await send(env, "POST", path, AUTHORIZED);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, forwarded: true });
  }
  assert.deepEqual(forwarded, [
    ["id:default", "POST", "/pi", "{}"],
    ["id:default", "POST", "/durable/read-task", "{}"],
  ]);
});

test("the object keeps its method and body checks and has no retired handlers", async () => {
  const ctx = { get storage() { return assert.fail("storage must not be used"); } };
  const agent = new EmDashPiDurableAgent(ctx, {});
  const call = (method, path, body) => agent.fetch(new Request(`https://worker.test${path}`, { method, body }));
  for (const path of ["/pi", "/durable/read-task"]) {
    assert.equal((await call("GET", path)).status, 405);
    for (const body of ["not-json", "[]", "null"]) {
      assert.equal((await call("POST", path, body)).status, 400);
    }
  }
  for (const [method, path] of UNAVAILABLE) {
    const response = await call(method, path, method === "POST" ? "{}" : undefined);
    assert.equal(response.status, 404, `${method} ${path}`);
  }
});
