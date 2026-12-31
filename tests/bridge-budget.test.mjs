import assert from "node:assert/strict";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import {
  BRIDGE_CALL_LIMIT,
  BridgeBudgetExhaustedError,
  createBridgeBudget,
  isBridgeBudgetExhaustedError,
} from "../src/bridge-budget.ts";
import { createHost } from "./host.mjs";

const admin = plugin.routes.admin.handler;
const editorPanel = plugin.routes["editor/assistant"].handler;
const suggestHeadline = plugin.routes["suggest/headline"].handler;

const BRIDGE_NAMESPACES = [
  "storage",
  "kv",
  "settings",
  "http",
  "email",
  "cron",
  "log",
  "users",
  "media",
  "content",
  "schema",
  "taxonomies",
  "bylines",
  "redirects",
  "comments",
];

/**
 * Independent outer host-boundary 30-call spy (`D3`, `D14`).
 * Meters all EmDash bridge namespaces synchronously before dispatch, counts failed calls,
 * aborts on call 31 (simulating host sandbox termination), and asserts the ceiling in `finally`
 * even when errors are caught inside or thrown out of the handler.
 */
async function withBridgeBudget(ctx, run, { hardLimit = 30, assertMax = 27 } = {}) {
  const trace = [];
  const meterMethod = (target, label, fn) => (...args) => {
    trace.push(label);
    if (trace.length > hardLimit) {
      throw new Error(`Sandbox bridge limit exceeded (${trace.length} > ${hardLimit}) at ${label}`);
    }
    return Reflect.apply(fn, target, args);
  };

  const wrapObj = (obj, prefix) => {
    if (!obj || typeof obj !== "object") return obj;
    return new Proxy(obj, {
      get(target, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return prop === "then" ? undefined : Reflect.get(target, prop, target);
        }
        const val = Reflect.get(target, prop, target);
        if (typeof val === "function") return meterMethod(target, `${prefix}.${prop}`, val);
        return val;
      },
    });
  };

  const wrapStorage = storage => {
    if (!storage || typeof storage !== "object") return storage;
    return new Proxy(storage, {
      get(target, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return prop === "then" ? undefined : Reflect.get(target, prop, target);
        }
        if (prop === "collection" && typeof target.collection === "function") {
          return name => wrapObj(target.collection(name), `storage.${String(name)}`);
        }
        const col = Reflect.get(target, prop, target);
        if (col && typeof col === "object") return wrapObj(col, `storage.${prop}`);
        return col;
      },
    });
  };

  const meteredCtx = new Proxy(ctx, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop === "then") {
        return prop === "then" ? undefined : Reflect.get(target, prop, target);
      }
      const val = Reflect.get(target, prop, target);
      if (prop === "storage") return wrapStorage(val);
      if (BRIDGE_NAMESPACES.includes(prop)) return wrapObj(val, prop);
      if (typeof val === "function") return val.bind(target);
      return val;
    },
  });

  try {
    const result = await run(meteredCtx, trace);
    return { result, calls: trace.length, trace };
  } finally {
    assert.ok(
      trace.length <= assertMax,
      `Expected <= ${assertMax} bridge calls, got ${trace.length}: ${trace.join(", ")}`,
    );
  }
}

function makeConnection(overrides = {}) {
  return {
    workerUrl: "https://pi.example.workers.dev",
    model: "test/default-chat",
    workerToken: "tok-123",
    workerBinding: "binding-1234567890123456",
    authorityMode: "propose_with_approval",
    enabledCollections: ["pages"],
    choices: [{
      actor: "u1",
      model: "test/default-chat",
      provider: { scope: "personal", id: "g1", providerId: "test", label: "Test", authType: "api_key" },
    }],
    ...overrides,
  };
}

const TEST_SITE_SCOPE = `${encodeURIComponent("https://site.example.test")}:${encodeURIComponent("binding-1234567890123456")}`;
const turnKeyFor = (actor = "u1") =>
  `active_turn:${encodeURIComponent(TEST_SITE_SCOPE)}:${encodeURIComponent(actor)}`;
const copyKeyFor = (actor = "u1") =>
  `reply_copy:${encodeURIComponent(TEST_SITE_SCOPE)}:${encodeURIComponent(actor)}`;

function findAskAgentAction(page) {
  const panel = page.blocks.find(b => b.type === "tab").panels[0];
  return panel.blocks[0].columns[0].find(b => b.block_id === "pi-prompt-form").submit.action_id;
}

function findActions(blocks, out = []) {
  for (const block of blocks ?? []) {
    if (block.type === "actions") out.push(...block.elements);
    if (block.type === "columns") for (const col of block.columns) findActions(col, out);
    if (block.type === "tab") for (const panel of block.panels) findActions(panel.blocks, out);
  }
  return out;
}

test("entrypoint manifest covers 100% of exported plugin routes and hooks", () => {
  const declaredRoutes = Object.keys(plugin.routes ?? {}).sort();
  const declaredHooks = Object.keys(plugin.hooks ?? {}).sort();
  assert.deepEqual(declaredRoutes, ["admin", "editor/assistant", "suggest/headline"]);
  assert.deepEqual(declaredHooks, []);
});

test("createBridgeBudget meters all 10 EmDash namespaces, preserves receiver binding, and fails closed on unknown surfaces", async () => {
  const calls = [];
  const rawCtx = {
    plugin: { id: "dinkus-pi", version: "0.1.2" },
    site: { name: "Site", url: "https://site.example.test", locale: "en" },
    url: path => `https://site.example.test${path}`,
    storage: {
      orders: {
        tag: "orders-col",
        async get(id) {
          assert.equal(this.tag, "orders-col");
          calls.push(`storage.orders.get:${id}`);
          return null;
        },
      },
      collection(name) {
        return {
          tag: `factory:${name}`,
          async count() {
            assert.equal(this.tag, `factory:${name}`);
            calls.push(`storage.${name}.count`);
            return 0;
          },
        };
      },
    },
    kv: {
      tag: "kv-ns",
      async get(key) {
        assert.equal(this.tag, "kv-ns");
        calls.push(`kv.get:${key}`);
        return null;
      },
    },
    settings: { async get(k) { calls.push(`settings.get:${k}`); return null; } },
    http: { async fetch(u) { calls.push(`http.fetch:${u}`); return new Response("ok"); } },
    email: { async send() { calls.push("email.send"); } },
    cron: { async list() { calls.push("cron.list"); return []; } },
    log: { info(msg) { calls.push(`log.info:${msg}`); } },
    users: { async get(id) { calls.push(`users.get:${id}`); return null; } },
    media: { async get(id) { calls.push(`media.get:${id}`); return null; } },
    content: {
      async get(c, id) { calls.push(`content.get:${c}/${id}`); return null; },
      async getTranslations(c, id) { calls.push(`content.getTranslations:${c}/${id}`); return { translationGroup: "g", translations: [] }; },
      async getPublicUrl(c, id) { calls.push(`content.getPublicUrl:${c}/${id}`); return null; },
    },
    schema: { async listCollections() { calls.push("schema.listCollections"); return []; } },
  };

  const budget = createBridgeBudget(rawCtx);
  const { get: detachedKvGet } = budget.ctx.kv;
  await detachedKvGet("k1");
  await budget.ctx.storage.orders.get("o1");
  await budget.ctx.storage.collection("items").count();
  await budget.ctx.settings.get("s1");
  await budget.ctx.http.fetch("https://example.test");
  await budget.ctx.email.send({ to: "a@b.test", subject: "s", text: "t" });
  await budget.ctx.cron.list();
  budget.ctx.log.info("ok");
  await budget.ctx.users.get("u1");
  await budget.ctx.media.get("m1");
  await budget.ctx.content.get("pages", "p1");
  await budget.ctx.content.getTranslations("pages", "p1");
  await budget.ctx.content.getPublicUrl("pages", "p1");
  await budget.ctx.schema.listCollections();
  assert.equal(budget.ctx.url("/x"), "https://site.example.test/x");
  assert.equal(budget.spent(), 14);
  assert.equal(budget.available(), BRIDGE_CALL_LIMIT - 14);

  // Unknown surfaces fail closed synchronously without spending calls.
  assert.throws(() => budget.ctx.unknownNamespace, /Unknown PluginContext surface/);
  assert.throws(() => budget.ctx.kv.unknownOp, /Unknown bridge method/);
  assert.throws(() => budget.ctx.storage.orders.unknownOp, /Unknown bridge method/);
  assert.equal(budget.spent(), 14);

  // Failed calls are still counted synchronously and never refunded.
  const failingBudget = createBridgeBudget({
    ...rawCtx,
    kv: {
      async get() {
        throw new Error("boom");
      },
    },
  });
  await assert.rejects(() => failingBudget.ctx.kv.get("k"), /boom/);
  assert.equal(failingBudget.spent(), 1);
  assert.equal(failingBudget.available(), 29);
});

test("createBridgeBudget enforces reservation algebra, validation, and nested scope isolation", async () => {
  const { ctx } = createHost();
  for (const badLimit of [-1, 31, NaN, Infinity, 1.5]) {
    assert.throws(() => createBridgeBudget(ctx, badLimit), RangeError);
  }
  assert.doesNotThrow(() => createBridgeBudget(ctx, 0));

  const budget = createBridgeBudget(ctx, 10);
  for (const badReserve of [-1, NaN, Infinity, 2.2]) {
    assert.throws(() => budget.reserve(badReserve), RangeError);
    assert.throws(() => budget.hasRoom(badReserve), RangeError);
  }
  assert.equal(budget.reserve(0, "zero").remaining(), 0);

  const outer = budget.reserve(6, "outer");
  assert.equal(budget.available(), 4);
  assert.equal(budget.reserved(), 6);
  // Unreserved root calls cannot steal reserved capacity.
  for (let i = 0; i < 4; i++) await budget.ctx.kv.get("k");
  assert.equal(budget.available(), 0);
  assert.throws(() => budget.ctx.kv.get("k"), err => isBridgeBudgetExhaustedError(err));

  // Nested scope cannot manufacture capacity beyond parent remaining.
  assert.throws(() => outer.reserve(7, "too-big"), err => isBridgeBudgetExhaustedError(err));
  const inner = outer.reserve(4, "inner");
  assert.equal(outer.remaining(), 2);
  assert.equal(inner.remaining(), 4);
  assert.equal(budget.spent() + budget.reserved(), 10);

  await inner.ctx.kv.get("a");
  assert.equal(inner.remaining(), 3);
  assert.equal(budget.spent(), 5);
  assert.equal(budget.reserved(), 5);

  // Release returns unused slots to parent / root cleanly.
  inner.release();
  assert.equal(outer.remaining(), 5);
  outer.release();
  assert.equal(budget.reserved(), 0);
  assert.equal(budget.available(), 5);
});

test("ask_agent stays <= 25 calls even under discovery outage, CAS contention on claimSend & post-turn save, and oversized reply copy", async () => {
  let modelCalls = 0;
  let sendCasFailures = 0;
  let turnCasFailures = 0;
  const host = createHost({
    role: 50,
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      modelCalls += 1;
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        id: "g1",
        model: "default-chat",
        status: "completed",
        reply: "R".repeat(70_000),
        responseModel: "default-chat",
      });
    },
  });

  // Load prompt form while schema is healthy.
  const loaded = await withBridgeBudget(host.ctx, mCtx => admin(host.route({ type: "page_load" }), mCtx));
  const actionId = findAskAgentAction(loaded.result);
  assert.ok(loaded.calls <= 27);

  // Trigger worst-case contention + discovery outage on ask_agent (historically 34 calls -> post-billing crash!).
  host.ctx.schema.listCollections = async () => {
    throw new Error("schema outage");
  };
  const origCas = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async (key, rev, val) => {
    if (key.startsWith("state:pi-sends:") && sendCasFailures < 2) {
      sendCasFailures += 1;
      return { applied: false };
    }
    if (key === turnKeyFor() && val.status === "completed" && turnCasFailures < 2) {
      turnCasFailures += 1;
      return { applied: false };
    }
    return origCas(key, rev, val);
  };

  const { result, calls } = await withBridgeBudget(
    host.ctx,
    mCtx => admin(host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Summarize." } }), mCtx),
    { hardLimit: 30, assertMax: 27 },
  );

  assert.equal(validateBlockResponse(result).valid, true);
  assert.equal(result.toast?.type, "success");
  assert.equal(modelCalls, 1);
  assert.equal(sendCasFailures, 2);
  assert.equal(turnCasFailures, 2);
  assert.ok(calls <= 25, `expected <= 25 calls on worst-case ask_agent, got ${calls}`);
  const turn = await host.ctx.kv.get(turnKeyFor());
  assert.equal(turn.status, "completed");
  assert.ok(typeof turn.operationId === "string" && turn.operationId.length > 0);
  const copy = await host.ctx.kv.get(copyKeyFor());
  assert.equal(copy.text.length, 70_000);
});

test("ask_agent crash-resume: persistent intent with operationId reconciles across reload and replay without double-billing", async () => {
  let modelCalls = 0;
  const host = createHost({
    role: 50,
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      modelCalls += 1;
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        id: "g1",
        model: "default-chat",
        status: "completed",
        reply: "Saved answer.",
      });
    },
  });

  const loaded = await withBridgeBudget(host.ctx, mCtx => admin(host.route({ type: "page_load" }), mCtx));
  const actionId = findAskAgentAction(loaded.result);

  // Simulate mid-invocation crash right after active_turn intent + http.fetch billed turn (post-turn write aborted).
  const origMutate = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async (key, rev, val) => {
    if (key === turnKeyFor() && val.status === "completed") {
      throw new Error("Simulated isolate crash after billing");
    }
    return origMutate(key, rev, val);
  };

  const crashed = await withBridgeBudget(
    host.ctx,
    mCtx => admin(host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Crash resume" } }), mCtx),
  );
  assert.equal(crashed.result.toast?.type, "error");
  assert.equal(modelCalls, 1);
  host.ctx.kv.compareAndSet = origMutate;

  const storedIntent = await host.ctx.kv.get(turnKeyFor());
  assert.equal(storedIntent.status, "running");
  assert.equal(storedIntent.operationId, actionId.split(".")[2]);

  // Simulate deadline expiry before reload/resume -> reload reconciles to Outcome unconfirmed with 0 model calls.
  await host.ctx.kv.set(turnKeyFor(), { ...storedIntent, deadlineAt: Date.now() - 1 });
  const reloaded = await withBridgeBudget(host.ctx, mCtx => admin(host.route({ type: "page_load" }), mCtx));
  assert.match(JSON.stringify(reloaded.result.blocks), /Outcome unconfirmed/);
  assert.equal(modelCalls, 1);

  // Replaying the same Send form fails idempotently and reconciles without re-calling the billed model.
  const replayed = await withBridgeBudget(
    host.ctx,
    mCtx => admin(host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Crash resume" } }), mCtx),
  );
  assert.equal(replayed.result.toast?.type, "error");
  assert.match(JSON.stringify(replayed.result.blocks), /Outcome unconfirmed/);
  assert.equal(modelCalls, 1);
});

test("ask_agent boundary+1 contention on post-turn CAS fails gracefully without throwing mid-write after billing", async () => {
  let modelCalls = 0;
  const host = createHost({
    role: 50,
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      modelCalls += 1;
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        id: "g1",
        model: "default-chat",
        status: "completed",
        reply: "Answer after contention.",
      });
    },
  });

  const loaded = await withBridgeBudget(host.ctx, mCtx => admin(host.route({ type: "page_load" }), mCtx));
  const actionId = findAskAgentAction(loaded.result);

  // Force ALL post-turn active_turn CAS attempts to lose (bounded at 3 attempts, 6 calls + 1 copy = 7 <= 8 reserved).
  const origCas = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async (key, rev, val) => {
    if (key === turnKeyFor() && val.status === "completed") {
      return { applied: false };
    }
    return origCas(key, rev, val);
  };

  const { result, calls } = await withBridgeBudget(
    host.ctx,
    mCtx => admin(host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Contended" } }), mCtx),
    { hardLimit: 30, assertMax: 27 },
  );
  assert.equal(modelCalls, 1);
  assert.equal(result.toast?.type, "error");
  assert.match(JSON.stringify(result.blocks), /Answer after contention\./);
  assert.ok(calls <= 27, `expected <= 27 calls, got ${calls}`);
});

test("ask_pi_title and propose_field_change stay <= 23 calls under claimSend + proposal_ledger contention", async () => {
  let modelCalls = 0;
  let sendFailures = 0;
  let ledgerFailures = 0;
  const host = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      modelCalls += 1;
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        id: "g1",
        model: "default-chat",
        status: "completed",
        reply: `Title Variant ${modelCalls}`,
      });
    },
  });
  host.ctx.content = {
    get: async (col, id) => ({ id, type: col, locale: "en", _rev: "rev-1", data: { title: "Saved Title" } }),
  };
  host.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });

  const entry = { collection: "pages", id: "p1", locale: "en" };
  const draft = { collection: "pages", entryId: "p1", locale: "en", baseRevision: "rev-1", fields: { title: "Saved Title" } };
  const panelLoad = await withBridgeBudget(
    host.ctx,
    mCtx => editorPanel(host.route({ type: "panel_load", draft }, entry), mCtx),
  );
  const askTitleBtn = findActions(panelLoad.result.blocks).find(el => el.action_id?.startsWith("ask_pi_title."));
  assert.ok(askTitleBtn);

  const origCas = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async (key, rev, val) => {
    if (key.startsWith("state:pi-sends:") && sendFailures < 2) {
      sendFailures += 1;
      return { applied: false };
    }
    if (key === "proposal_ledger" && ledgerFailures < 2) {
      ledgerFailures += 1;
      return { applied: false };
    }
    return origCas(key, rev, val);
  };

  // Historically 31 calls (post-billing crash!) when claimSend and proposal_ledger contended.
  const titleRes = await withBridgeBudget(
    host.ctx,
    mCtx => editorPanel(host.route({ type: "block_action", action_id: askTitleBtn.action_id, draft }, entry), mCtx),
    { hardLimit: 30, assertMax: 27 },
  );
  assert.equal(titleRes.result.toast?.type, "success");
  assert.equal(modelCalls, 1);
  assert.ok(titleRes.calls <= 23, `expected <= 23 calls for ask_pi_title, got ${titleRes.calls}`);

  // Also test propose_field_change with model turn + CAS contention.
  sendFailures = 0;
  ledgerFailures = 0;
  const openForm = await withBridgeBudget(
    host.ctx,
    mCtx => editorPanel(host.route({ type: "block_action", action_id: "open_propose_form", draft }, entry), mCtx),
  );
  const formAction = openForm.result.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form").submit.action_id;
  const proposeRes = await withBridgeBudget(
    host.ctx,
    mCtx => editorPanel(
      host.route({ type: "form_submit", action_id: formAction, values: { field: "title", proposed: "" }, draft }, entry),
      mCtx,
    ),
    { hardLimit: 30, assertMax: 27 },
  );
  assert.equal(proposeRes.result.toast?.type, "success");
  assert.equal(modelCalls, 2);
  assert.ok(proposeRes.calls <= 18, `expected <= 18 calls for propose_field_change, got ${proposeRes.calls}`);
});

test("exhaustive BridgeBudgetExhaustedError injection propagates cleanly without swallowed errors or extra fallback calls", async () => {
  for (let failAt = 1; failAt <= 14; failAt += 1) {
    let calls = 0;
    let modelCalls = 0;
    const host = createHost({
      role: 50,
      initialConnection: makeConnection(),
      httpFetch: async (_url, init) => {
        modelCalls += 1;
        const body = JSON.parse(init.body);
        return Response.json({
          ok: true,
          binding: body.binding,
          scope: body.scope,
          id: "g1",
          model: "default-chat",
          status: "completed",
          reply: "Ok",
        });
      },
    });
    const loaded = await admin(host.route({ type: "page_load" }), host.ctx);
    const actionId = findAskAgentAction(loaded);

    let logCalls = 0;
    host.ctx.log.error = () => { logCalls += 1; };
    host.ctx.log.warn = () => { logCalls += 1; };
    host.ctx.log.info = () => { logCalls += 1; };

    let injected = false;
    const wrapFault = (obj, area) => new Proxy(obj, {
      get(target, prop) {
        const val = Reflect.get(target, prop, target);
        if (typeof val !== "function") return val;
        return (...args) => {
          calls += 1;
          if (calls === failAt) {
            injected = true;
            throw new BridgeBudgetExhaustedError(`Injected exhaustion at ${area}.${String(prop)}`, {
              spent: failAt - 1,
              limit: 30,
              reserved: 0,
              scope: "injected",
            });
          }
          if (injected) {
            throw new Error(`Unexpected fallback bridge call after exhaustion: ${area}.${String(prop)}`);
          }
          return Reflect.apply(val, target, args);
        };
      },
    });
    const faultyCtx = {
      ...host.ctx,
      schema: wrapFault(host.ctx.schema, "schema"),
      kv: wrapFault(host.ctx.kv, "kv"),
      settings: wrapFault(host.ctx.settings, "settings"),
      http: wrapFault(host.ctx.http, "http"),
    };

    const res = await admin(
      host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Fault check" } }),
      faultyCtx,
    ).catch(err => err);
    if (injected) {
      assert.equal(isBridgeBudgetExhaustedError(res), true, `failAt=${failAt}: expected rethrown BridgeBudgetExhaustedError, got ${res}`);
      assert.equal(calls, failAt, `failAt=${failAt}: must stop immediately without fallback calls`);
      assert.equal(logCalls, 0, `failAt=${failAt}: must not emit unreserved log calls`);
    } else {
      assert.equal(modelCalls <= 1, true);
    }
  }
});

test("all remaining admin, editor/assistant, and suggest/headline entrypoints stay <= 27 calls under withBridgeBudget", async () => {
  const counts = {};

  // 1. Setup & save_connection
  {
    const host = createHost({
      role: 50,
      httpFetch: async (_u, init) => {
        const body = JSON.parse(init.body);
        return Response.json({ ok: true, scope: body.scope, binding: body.binding, revision: "r1", providers: [] });
      },
    });
    const setup = await withBridgeBudget(host.ctx, c => admin(host.route({ type: "page_load" }), c));
    counts.admin_setup = setup.calls;
    const saved = await withBridgeBudget(host.ctx, c => admin(host.route({
      type: "form_submit",
      action_id: "save_connection",
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "tok-123", authorityMode: "propose_with_approval" },
    }), c));
    counts.admin_save_connection = saved.calls;
  }

  // 2. Workspace actions (page_load, pi_list, save_collections, approve_proposal, collaborate_entry, apply, suggest/headline)
  {
    const host = createHost({
      role: 50,
      initialConnection: makeConnection(),
      initialProposals: [{
        proposalId: "prop_1",
        model: "test/default-chat",
        collection: "pages",
        entryId: "p1",
        locale: "en",
        field: "title",
        before: "Old",
        after: "New",
        summary: "pages/p1: Old -> New",
        targetTool: "editor:draft_patch",
        createdAt: "2026-12-28T00:00:00.000Z",
      }],
      httpFetch: async (_u, init) => {
        const body = JSON.parse(init.body);
        if (body.action === "list") {
          return Response.json({
            ok: true,
            scope: body.scope,
            binding: body.binding,
            revision: "r1",
            providers: [{ id: "test", name: "Test", key: true }],
            active: { id: "g1", providerId: "test", label: "Test", authType: "api_key", models: ["default-chat"] },
          });
        }
        return Response.json({
          ok: true,
          scope: body.scope,
          binding: body.binding,
          id: "g1",
          model: "default-chat",
          status: "completed",
          reply: "Fresh Headline",
          responseModel: "default-chat",
        });
      },
    });
    host.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
    const entry = { collection: "pages", id: "p1", locale: "en" };
    const draft = { collection: "pages", entryId: "p1", locale: "en", fields: { title: "Old" } };

    counts.admin_page_load = (await withBridgeBudget(host.ctx, c => admin(host.route({ type: "page_load" }), c))).calls;
    counts.admin_pi_list = (await withBridgeBudget(host.ctx, c => admin(host.route({ type: "block_action", action_id: "pi_list" }), c))).calls;
    counts.admin_save_collections = (await withBridgeBudget(host.ctx, c => admin(host.route({
      type: "form_submit",
      action_id: "save_collections",
      values: { enabledCollections: ["pages"] },
    }), c))).calls;
    counts.admin_approve_proposal = (await withBridgeBudget(host.ctx, c => admin(host.route({
      type: "block_action",
      action_id: "approve_proposal",
      value: "prop_1",
    }), c))).calls;
    counts.editor_panel_load = (await withBridgeBudget(host.ctx, c => editorPanel(host.route({ type: "panel_load", draft }, entry), c))).calls;
    counts.editor_apply = (await withBridgeBudget(host.ctx, c => editorPanel(host.route({
      type: "block_action",
      action_id: "apply_entry_proposal",
      value: "prop_1",
      draft,
    }, entry), c))).calls;
    counts.editor_collaborate = (await withBridgeBudget(host.ctx, c => editorPanel(host.route({
      type: "form_submit",
      action_id: "collaborate_entry",
      values: { instruction: "Polish copy" },
    }, entry), c))).calls;
    counts.suggest_headline = (await withBridgeBudget(host.ctx, c => suggestHeadline(host.route({
      requestId: "req-1",
      before: "Old Headline",
    }), c))).calls;
  }

  for (const [name, count] of Object.entries(counts)) {
    assert.ok(count <= 27, `${name} exceeded 27 calls: ${count}`);
  }
});
