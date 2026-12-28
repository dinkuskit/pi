import { test } from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { createHost } from "./host.mjs";
import {
  fieldValue,
  formatProposalLink,
  headlineProposals,
  parseProposalLink,
  sectionTarget,
} from "../host/headlines.mjs";
import { homeHeadlines } from "../host/home.mjs";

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
    before: target.before,
    view: { resource: design, headline: target.before, base: target.base },
  };
  const host = createHost({
    initialConnection: connection,
    httpFetch: async (_, { body }) => {
      const { action, actor, binding, scope, id, model, prompt } = JSON.parse(body);
      assert.deepEqual([action, actor, scope, id, model], ["turn", "u1", "personal", provider.id, "one"]);
      assert.ok(prompt.includes(state.before));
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
    { blockVersion: 1, blockKey: "different" }, { blockType: "home_opener", blockVersion: 1, field: "eyebrow" },
    { blockType: "home_opener", blockVersion: 1, field: "deck" }, { blockType: "query_card", blockVersion: 1, field: "heading" }]) {
    Object.assign(state.view, edit);
    await assert.rejects(make().get(ref));
  }
});

test("keyed homepage section proposals support hero and section fields with strict limits", async () => {
  const cases = [
    { blockKey: "hero-1", blockType: "store_hero", field: "headline", before: "Still here", reply: "Fresh goods", max: 160 },
    { blockKey: "hero-1", blockType: "store_hero", field: "eyebrow", before: "Featured", reply: "New arrival", max: 80 },
    { blockKey: "hero-1", blockType: "store_hero", field: "deck", before: "Everyday essentials.", reply: "d".repeat(320), max: 320 },
    { blockKey: "opener-1", blockType: "home_opener", field: "eyebrow", before: "Seasonal", reply: "Spring edit", max: 80 },
    { blockKey: "opener-1", blockType: "home_opener", field: "deck", before: "Built for daily use.", reply: "Light, durable goods made for daily routines.", max: 320 },
    { blockKey: "query-1", blockType: "query_card", field: "heading", before: "Latest notes", reply: "Field dispatches", max: 160 },
    { blockKey: "faq-1", blockType: "collapsible_section", field: "heading", before: "Care instructions", reply: "How to care", max: 160 },
    { blockKey: "specs-1", blockType: "spec_table", field: "heading", before: "Materials", reply: "Specs and fabrics", max: 160 },
  ];

  for (const c of cases) {
    const { state, make, invoke, rows } = fixture();
    const sectionReq = { design, base: target.base, blockKey: c.blockKey, blockType: c.blockType, blockVersion: 1, field: c.field, before: c.before };
    state.before = c.before;
    state.view = { resource: design, base: target.base, blockKey: c.blockKey, blockType: c.blockType, blockVersion: 1, field: c.field, value: c.before, headline: c.before };
    state.result = { reply: c.reply };

    // Over-limit reply fails closed and deletes reservation.
    state.result = { reply: "z".repeat(c.max + 1) };
    await assert.rejects(make().request(sectionReq));
    assert.equal(rows.size, 0);

    // Valid reply succeeds and binds to the exact field.
    state.result = { reply: c.reply };
    const projectLinks = new Map();
    const projects = {
      async open(_, ref) { return ref; },
      async add(_, ref) { projectLinks.set(ref.id, ref); },
    };
    const host = homeHeadlines({
      projectId: "proj-1",
      projects,
      reader: { open: async () => structuredClone(state.view) },
      storeId: "shop",
      actorId: "u1",
      storage: {
        async getVersioned(k) { return structuredClone(rows.get(k)); },
        async compareAndSet(k, old, value) {
          if ((rows.get(k)?.revision ?? null) !== old) return { applied: false };
          const revision = crypto.randomUUID();
          rows.set(k, { value: structuredClone(value), revision });
          return { applied: true, revision };
        },
        async compareAndDelete(k, old) {
          if (rows.get(k)?.revision === old) rows.delete(k);
        },
      },
      authorize: async () => true,
      suggest: invoke,
    });
    const ref = await host.propose(design, target.base);
    await host.link(ref);
    await host.review(ref, "approved");
    const option = await host.option(ref, "Option B");
    assert.deepEqual(option.target, sectionReq);
    assert.equal(option.headline, c.reply);
    if (c.field === "headline") {
      assert.equal(Object.hasOwn(option, "value"), false);
    } else {
      assert.equal(option.value, c.reply);
    }

    // Wrong field or blockType fails closed on reopen.
    state.view.blockType = c.blockType === "spec_table" ? "query_card" : "spec_table";
    await assert.rejects(make().get(ref));
    state.view.blockType = c.blockType;
    if (c.blockType === "store_hero" || c.blockType === "home_opener") {
      state.view.field = c.field === "eyebrow" ? "headline" : "eyebrow";
      await assert.rejects(make().alternative(ref));
    }
  }
});

test("section validation rejects invalid block/field combinations, conflicting text, and mismatched route fields", async () => {
  const { state, make, invoke, rows } = fixture();
  for (const bad of [
    { blockKey: "q1", blockType: "query_card", blockVersion: 1, field: "headline" },
    { blockKey: "q1", blockType: "query_card", blockVersion: 1, field: "eyebrow" },
    { blockKey: "q1", blockType: "query_card", blockVersion: 1, field: "deck" },
    { blockKey: "h1", blockType: "store_hero", blockVersion: 1, field: "heading" },
    { blockKey: "f1", blockType: "collapsible_section", blockVersion: 1, field: "headline" },
    { blockKey: "s1", blockType: "spec_table", blockVersion: 1, field: "deck" },
    { blockKey: "h1", blockType: "constructor", blockVersion: 1, field: "headline" },
    { blockKey: "h1", blockType: "store_hero", blockVersion: 1, field: "__proto__" },
    { blockKey: "h1", blockType: "store_hero", blockVersion: 2, field: "eyebrow" },
  ]) {
    assert.throws(() => sectionTarget(bad));
    if (bad.blockVersion === 1) {
      assert.ok((await invoke({ requestId: "req1", before: "Still here", blockType: bad.blockType, field: bad.field })).error);
    }
  }
  assert.ok((await invoke({ requestId: "req2", before: "Still here", blockType: "store_hero" })).error);
  assert.ok((await invoke({ requestId: "req3", before: "Still here", field: "eyebrow" })).error);
  assert.equal(state.calls, 0);

  // Conflicting value/headline aliases must fail closed.
  assert.throws(() => fieldValue({ value: "One", headline: "Two" }));
  assert.equal(fieldValue({ value: "Same", headline: "Same" }), "Same");
  assert.equal(fieldValue({ headline: "Legacy" }), "Legacy");
  assert.equal(fieldValue({ value: "New" }), "New");

  // Default field resolves per block type when reader omits view.field.
  assert.equal(sectionTarget({ blockKey: "q1", blockType: "query_card", blockVersion: 1 }).field, "heading");
  assert.equal(sectionTarget({ blockKey: "h1", blockType: "store_hero", blockVersion: 1 }).field, "headline");

  // Over-limit before for eyebrow fails closed.
  const eyebrowTarget = { design, base: target.base, blockKey: "hero-1", blockType: "store_hero", blockVersion: 1, field: "eyebrow", before: "x".repeat(81) };
  state.view = { resource: design, base: target.base, blockKey: "hero-1", blockType: "store_hero", blockVersion: 1, field: "eyebrow", value: eyebrowTarget.before };
  await assert.rejects(make().request(eyebrowTarget));
  assert.ok((await invoke({ requestId: "req4", before: eyebrowTarget.before, blockType: "store_hero", field: "eyebrow" })).error);

  // Mismatched result.field from route fails closed without persisting.
  const validEyebrow = { ...eyebrowTarget, before: "Featured" };
  state.view = { resource: design, base: target.base, blockKey: "hero-1", blockType: "store_hero", blockVersion: 1, field: "eyebrow", value: "Featured" };
  await assert.rejects(
    make({ suggest: async ({ requestId }) => ({ requestId, actor: "u1", field: "headline", headline: "Wrong field", model: "test/one" }) }).request(validEyebrow),
  );
  await assert.rejects(
    make({ suggest: async ({ requestId }) => ({ requestId, actor: "u1", headline: "Missing field", model: "test/one" }) }).request(validEyebrow),
  );
  await assert.rejects(
    make({ suggest: async ({ requestId }) => ({ requestId, actor: "u1", field: "eyebrow", value: "One", headline: "Two", model: "test/one" }) }).request(validEyebrow),
  );
  assert.equal(rows.size, 0);
});

test("cross-device reopen resolves stable ID links across stores without resubmitting or billing", async () => {
  const { state, make, rows } = fixture();
  const sectionTargetDef = {
    design,
    base: target.base,
    blockKey: "hero-1",
    blockType: "store_hero",
    blockVersion: 1,
    field: "eyebrow",
    before: "Featured",
  };
  state.before = "Featured";
  state.view = {
    resource: design,
    base: target.base,
    blockKey: "hero-1",
    blockType: "store_hero",
    blockVersion: 1,
    field: "eyebrow",
    value: "Featured",
    headline: "Featured",
  };
  state.result = { reply: "New arrival" };

  // 1. Start a section proposal on phone.
  const ref = await make().request(sectionTargetDef);
  assert.equal(state.calls, 1);
  const url = formatProposalLink("https://shop.example", design, ref);

  // URL contains only store, entry, and proposal IDs—no credentials, text, or decisions.
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/_emdash/pi/proposals");
  assert.deepEqual([...parsed.searchParams.keys()].sort(), ["entry", "proposal", "store"]);
  assert.doesNotMatch(url, /New arrival|Featured|approved|rejected|demo-only|token|decision|verdict/i);
  assert.deepEqual(parseProposalLink(url), { storeId: "shop", entryId: "home", proposalId: ref.id });

  // Reject malformed or over-broad URLs.
  const withUserinfo = new URL(url);
  withUserinfo.username = "alice";
  withUserinfo.password = "example";
  for (const bad of [
    "http://shop.example/_emdash/pi/proposals?store=shop&entry=home&proposal=" + ref.id,
    withUserinfo.toString(),
    url + "#fragment",
    url + "&extra=value",
    url + "&headline=Spoofed",
    url + "&decision=approved",
    url + "&store=other",
    "https://shop.example/other?store=shop&entry=home&proposal=" + ref.id,
    "https://shop.example/_emdash/pi/proposals?store=shop&proposal=" + ref.id,
  ]) {
    assert.throws(() => parseProposalLink(bad), /Invalid proposal link/);
  }
  assert.throws(() => formatProposalLink("http://shop.example", design, ref), /Invalid proposal link/);
  assert.throws(() => formatProposalLink("https://shop.example?x=1", design, ref), /Invalid proposal link/);

  // 2. Reopen on laptop with no provider/billing connection ($0 store AI).
  const laptop = make({ suggest: undefined });
  const reopened = await laptop.reopen(url);
  assert.equal(reopened.proposalRef.id, ref.id);
  assert.equal(reopened.proposalRef.storeId, "shop");
  assert.equal(reopened.target.design.id, "home");
  assert.equal(reopened.target.field, "eyebrow");
  assert.equal(reopened.value, "New arrival");
  assert.equal(reopened.review, null);
  assert.equal(state.calls, 1);

  // Signing into another store reveals nothing without reading storage or opening the design.
  let foreignReads = 0;
  let foreignOpens = 0;
  const otherStore = make({
    storeId: "other-shop",
    suggest: undefined,
    storage: {
      getVersioned: async () => { foreignReads++; },
      compareAndSet: async () => ({ applied: false }),
      compareAndDelete: async () => {},
    },
    open: async () => { foreignOpens++; return structuredClone(state.view); },
  });
  await assert.rejects(otherStore.reopen(url), /Proposal unavailable/);
  assert.equal(foreignReads, 0);
  assert.equal(foreignOpens, 0);

  // Mismatched entry ID or missing permission fails closed.
  const wrongEntry = formatProposalLink("https://shop.example", { ...design, id: "about" }, ref);
  await assert.rejects(laptop.reopen(wrongEntry), /Proposal unavailable/);
  state.permitted = false;
  await assert.rejects(laptop.reopen(url), /Access denied/);
  state.permitted = true;

  // 3. Record a decision in EmDash, then reopen without resubmitting.
  const review = await laptop.review(ref, "approved");
  const afterReview = await laptop.reopen(url);
  assert.equal(afterReview.review.decision, "approved");
  assert.equal(afterReview.review.decidedAt, review.decidedAt);
  assert.equal(state.calls, 1);

  // 4. homeHeadlines enforces project membership on proposalUrl and reopen.
  const links = new Set();
  const projects = {
    async open(pid, item) {
      assert.equal(pid, "proj-1");
      if (item.kind === "proposal") assert.ok(links.has(item.id), "Not linked");
      return item;
    },
    async add(pid, item) {
      assert.equal(pid, "proj-1");
      links.add(item.id);
    },
  };
  const host = homeHeadlines({
    projectId: "proj-1",
    projects,
    reader: { open: async () => structuredClone(state.view) },
    storeId: "shop",
    actorId: "u1",
    storage: {
      async getVersioned(k) { return structuredClone(rows.get(k)); },
      async compareAndSet(k, old, value) {
        if ((rows.get(k)?.revision ?? null) !== old) return { applied: false };
        const revision = crypto.randomUUID();
        rows.set(k, { value: structuredClone(value), revision });
        return { applied: true, revision };
      },
      async compareAndDelete(k, old) {
        if (rows.get(k)?.revision === old) rows.delete(k);
      },
    },
    authorize: async () => true,
  });
  await assert.rejects(host.proposalUrl("https://shop.example", ref), /Not linked/);
  await assert.rejects(host.reopen(url), /Not linked/);
  await host.link(ref);
  assert.equal(await host.proposalUrl("https://shop.example", ref), url);
  assert.equal((await host.reopen(url)).review.decision, "approved");

  // 5. Web Request handler binds the emitted URL path directly to the host reader.
  const { handleReopen } = host;
  const ok = await handleReopen(new Request(url));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await ok.json()).review.decision, "approved");
  assert.equal((await handleReopen(new Request(url, { method: "POST" }))).status, 405);
  assert.equal((await handleReopen(new Request(url + "&extra=1"))).status, 400);
  assert.equal((await handleReopen(new Request(wrongEntry))).status, 404);
  assert.equal((await otherStore.handleReopen(new Request(url))).status, 404);
  state.permitted = false;
  assert.equal((await laptop.handleReopen(new Request(url))).status, 403);
  state.permitted = true;
});

test("ordinary EmDash entries support title proposals outside Canvas and pages", async () => {
  const { state, make, invoke, host } = fixture();
  const entry = { v: 1, owner: "emdash", kind: "entry", id: "summer-acoustic-night", storeId: "personal", revision: "rev1" };
  const conn = { ...connection, enabledCollections: ["events"] };
  await host.ctx.settings.compareAndSet("connection", "1", JSON.stringify(conn));
  state.before = "Summer Acoustic Night";
  state.view = { resource: entry, base: "rev1", blockKey: "title", field: "title", value: state.before };
  state.result = { reply: "Summer Acoustic Night — Courtyard Edition" };

  // Disabled collection fails closed.
  const disabled = await invoke({ requestId: "evt-req-0", before: state.before, collection: "posts", field: "title" });
  assert.equal(disabled.status, "failed");
  assert.equal(state.calls, 0);

  // Invalid collection slug fails closed.
  const badCol = await invoke({ requestId: "evt-req-bad", before: state.before, collection: "../etc", field: "title" });
  assert.ok(badCol.error);

  // Direct route call with collection: "events" + field: "title" succeeds.
  const direct = await invoke({ requestId: "evt-req-1", before: state.before, collection: "events", field: "title" });
  assert.equal(direct.field, "title");
  assert.equal(direct.value, "Summer Acoustic Night — Courtyard Edition");
  assert.equal(direct.headline, "Summer Acoustic Night — Courtyard Edition");

  // Host helper supports owner: "emdash", kind: "entry", field: "title" end-to-end.
  const pi = make({ storeId: "personal" });
  const ref = await pi.request({
    design: entry,
    base: "rev1",
    blockKey: "title",
    field: "title",
    collection: "events",
    before: state.before,
  });
  const url = formatProposalLink("https://events.example", entry, ref);
  const reopened = await make({ storeId: "personal", suggest: undefined }).reopen(url);
  assert.equal(reopened.value, "Summer Acoustic Night — Courtyard Edition");
  assert.equal(reopened.target.collection, "events");
  await pi.review(ref, "approved");
  assert.equal((await pi.alternative(ref)).value, "Summer Acoustic Night — Courtyard Edition");
});
