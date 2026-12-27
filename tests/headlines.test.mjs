import { test } from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { createHost } from "./host.mjs";
import { headlineProposals } from "../host/headlines.mjs";

const design = { v: 1, owner: "canvas", kind: "design", id: "home", storeId: "shop", revision: "r1" };
const target = {
  design,
  blockKey: "store-home-opener",
  field: "headline",
  base: "base1",
  before: "Still here",
};
const provider = { scope: "personal", id: "personal-1", providerId: "test", authType: "oauth" };
const connection = {
  workerUrl: "https://fixture.invalid",
  workerToken: "demo-only",
  workerBinding: "worker1",
  enabledCollections: ["pages"],
  model: "test/one",
  authorityMode: "read_only",
  choices: [{ actor: "u1", provider, model: "test/one" }],
};

function fixture() {
  const rows = new Map();
  const storage = {
    async getVersioned(k) {
      return structuredClone(rows.get(k));
    },
    async compareAndSet(k, old, value) {
      if ((rows.get(k)?.revision ?? null) !== old) return { applied: false };
      const revision = crypto.randomUUID();
      rows.set(k, { value: structuredClone(value), revision });
      return { applied: true, revision };
    },
    async compareAndDelete(k, old) {
      if (rows.get(k)?.revision === old) rows.delete(k);
    },
  };
  const route = plugin.routes["suggest/headline"];
  assert.equal(route.public, false);
  assert.equal(route.permission, "content:edit_any");
  assert.deepEqual(route.methods, ["POST"]);
  const state = {
    permitted: true,
    calls: 0,
    view: { resource: design, headline: target.before, base: target.base },
  };
  const host = createHost({
    initialConnection: connection,
    httpFetch: async (_, { body }) => {
      const { action, actor, binding, scope, id, model, prompt } = JSON.parse(body);
      assert.deepEqual([action, actor, scope, id, model], ["turn", "u1", "personal", provider.id, "one"]);
      assert.ok(prompt.includes(target.before));
      state.calls++;
      await state.during?.();
      return Response.json({
        ok: true,
        id,
        scope,
        model,
        binding,
        status: "completed",
        reply: "A fresh start",
        ...state.result,
      });
    },
  });
  const invoke = (input, actor = "u1", role = 40) =>
    route.handler({ ...host.route(input), user: { id: actor, role } }, host.ctx);
  const options = {
    storage,
    storeId: "shop",
    actorId: "u1",
    authorize: async () => state.permitted,
    open: async () => structuredClone(state.view),
    suggest: invoke,
  };
  return { state, host, rows, invoke, make: (changes) => headlineProposals({ ...options, ...changes }) };
}

test("review is durable, exclusive and independent of chat and disconnection", async () => {
  const { make, state, host } = fixture();
  const ref = await make().request(target);
  assert.equal(state.calls, 1);
  assert.equal(ref.owner, "pi");
  await assert.rejects(make().alternative(ref));
  const decisions = await Promise.allSettled([make().review(ref, "approved"), make().review(ref, "rejected")]);
  assert.equal(decisions.filter((d) => d.status === "fulfilled").length, 1);
  const item = await make().get(ref);
  assert.deepEqual(item.target, target);
  assert.equal(item.attribution.initiator, "u1");
  assert.equal(item.attribution.model, "test/one");
  assert.equal(item.headline, "A fresh start");
  assert.equal(item.review.reviewerId, "u1");
  host.stored.clear();
  host.kv.clear();
  const detached = make({ suggest: undefined });
  if (item.review.decision === "approved") assert.deepEqual(await detached.alternative(ref), item);
  else await assert.rejects(detached.alternative(ref));
  assert.deepEqual(await detached.get(ref), item);
  await assert.rejects(detached.review(ref, "approved"));
  state.permitted = false;
  await assert.rejects(detached.get(ref));
  await assert.rejects(detached.alternative(ref));
  assert.equal(state.calls, 1);
});

test("wrong target, actor, reply, changed grants and stale turns fail closed", async () => {
  const { state, make, invoke, rows, host } = fixture();
  for (const bad of [
    { field: "title" },
    { base: "changed" },
    { before: "wrong" },
    { blockKey: "other" },
    { design: { ...design, storeId: "other" } },
    { design: { ...design, revision: "r2" } },
  ]) {
    await assert.rejects(make().request({ ...target, ...bad }));
  }
  const request = { requestId: "abc", before: target.before };
  assert.ok((await invoke(request, "u2")).error);
  assert.ok((await invoke(request, "u1", 10)).error);
  assert.equal(state.calls, 0);
  for (const result of [
    { status: "truncated" },
    { reply: "two\nlines" },
    { reply: target.before },
    { reply: "x".repeat(161) },
    { id: "other" },
    { model: "other" },
  ]) {
    state.result = result;
    await assert.rejects(make().request(target));
  }
  state.result = {};
  for (const changes of [{ actor: "other" }, { requestId: "other" }]) {
    await assert.rejects(
      make({ suggest: async (input) => ({ ...(await invoke(input)), ...changes }) }).request(target),
    );
  }
  state.during = () => {
    state.permitted = false;
  };
  await assert.rejects(make().request(target));
  state.permitted = true;
  state.during = () => {
    state.view.base = "new";
  };
  await assert.rejects(make().request(target));
  state.view.base = target.base;
  state.during = () => host.stored.clear();
  await assert.rejects(make().request(target));
  assert.equal(rows.size, 0);
});

test("historical proposals stay readable without authorizing another preview", async () => {
  const { state, make } = fixture();
  const pi = make();
  const ref = await pi.request(target);
  await pi.review(ref, "approved");
  assert.equal((await pi.alternative(ref)).headline, "A fresh start");
  for (const value of [
    { ...ref, storeId: "elsewhere" },
    { ...ref, kind: "design" },
    { ...ref, revision: "r2" },
  ]) {
    await assert.rejects(pi.get(value));
  }
  const pending = await pi.request(target);
  state.view.historical = true;
  assert.equal((await pi.get(ref)).target.design.revision, "r1");
  await assert.rejects(pi.alternative(ref));
  await assert.rejects(pi.review(pending, "approved"));
});

test("headline failures preserve safe Pi guidance without saving or retrying", async () => {
  for (const [reason, guidance, status = "failed"] of [
    ["billing", /billing and usage limits/],
    ["auth", /sign-in/],
    ["renew", /prompt was not sent/],
    ["timeout", /time ran out/],
    ["access", /access to the selected model/],
    ["limit", /rate limit/],
    ["constructor", /may have received/, "unconfirmed"],
    ["unknown", /may have received/, "unconfirmed"],
  ]) {
    const { state, rows, make } = fixture();
    state.result = { status: "failed", reason, reply: "private detail", error: "private detail" };
    await assert.rejects(make().request(target), (error) => {
      assert.equal(error.status, status);
      assert.match(error.message, guidance);
      assert.doesNotMatch(error.message, /private detail/);
      return true;
    });
    assert.equal(rows.size, 0);
    assert.equal(state.calls, 1);
  }
});

test("lost or untrusted responses warn about duplicate delivery without exposing diagnostics", async () => {
  const { make, rows, state } = fixture();
  for (const suggest of [
    async () => { throw new Error("private detail"); },
    async ({ requestId }) => ({ requestId, actor: "u1", status: "failed", error: "private detail" }),
    async () => ({ requestId: "wrong", actor: "u1", status: "failed", error: "Check your sign-in under Providers." }),
  ]) {
    await assert.rejects(make({ suggest }).request(target), {
      status: "unconfirmed",
      message: "The provider may have received this prompt. Check before retrying to avoid sending it twice.",
    });
  }
  state.during = () => { throw new Error("private detail"); };
  await assert.rejects(make().request(target), { status: "unconfirmed", message: /may have received/ });
  assert.equal(state.calls, 1);
  assert.equal(rows.size, 0);
});

test("an incomplete answer and a missing connection are confirmed failures", async () => {
  const { make, rows, state, host } = fixture();
  state.result = { status: "interrupted", reply: "private partial output" };
  await assert.rejects(make().request(target), { status: "failed", message: "No complete alternative available" });
  host.stored.clear();
  await assert.rejects(make().request(target), { status: "failed", message: /Choose a provider/ });
  assert.equal(state.calls, 1);
  assert.equal(rows.size, 0);
});

const hero = { blockKey: "hero-2", blockType: "store_hero", blockVersion: 1 };

test("selection binds a proposal to the same native block even when both headings match", async () => {
  const { state, make, rows } = fixture();
  Object.assign(state.view, hero);
  for (const bad of [
    { blockKey: "hero-3" }, { blockKey: "" }, { blockType: "home_opener" },
    { blockType: undefined }, { blockVersion: 2 }, { blockVersion: undefined },
    { field: "image" }, { field: "title" },
  ]) {
    await assert.rejects(make().request({ ...target, ...hero, ...bad }));
  }
  for (const invalid of [
    { blockType: "other" }, { blockVersion: 2 }, { blockVersion: "1" }, { blockKey: "bad/key" },
  ]) {
    Object.assign(state.view, hero, invalid);
    await assert.rejects(make().request({ ...target, ...hero, ...invalid }));
  }
  assert.equal(state.calls, 0);
  Object.assign(state.view, hero);
  state.during = () => { state.view.blockKey = "hero-3"; };
  await assert.rejects(make().request({ ...target, ...hero }));
  assert.equal(rows.size, 0);
  state.during = undefined;
  for (const blockType of ["store_hero", "home_opener"]) {
    const fields = { ...hero, blockType };
    Object.assign(state.view, fields);
    const request = { ...target, ...fields };
    const ref = await make().request(request);
    const stored = await make().get(ref);
    assert.deepEqual(stored.target, request);
    state.view.blockKey = "hero-3";
    await assert.rejects(make().review(ref, "approved"));
    Object.assign(state.view, fields);
    await make().review(ref, "approved");
    assert.equal((await make().alternative(ref)).headline, stored.headline);
    state.view.blockType = blockType === "home_opener" ? "store_hero" : "home_opener";
    await assert.rejects(make().alternative(ref));
    await assert.rejects(make().get(ref));
  }
});

test("legacy proposals reopen only on the original version-one HomeOpener", async () => {
  const { state, make } = fixture();
  const ref = await make().request(target);
  Object.assign(state.view, { blockKey: target.blockKey, blockType: "home_opener", blockVersion: 1 });
  assert.deepEqual((await make().get(ref)).target, target);
  await make().review(ref, "approved");
  assert.equal((await make().alternative(ref)).headline, "A fresh start");
  for (const edit of [{ blockType: "store_hero" }, { blockType: "home_opener", blockVersion: 2 },
    { blockVersion: 1, blockKey: "different" }]) {
    Object.assign(state.view, edit);
    await assert.rejects(make().get(ref));
  }
});
