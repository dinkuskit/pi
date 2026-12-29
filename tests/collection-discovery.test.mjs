import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import guidance from "../host/turn-messages.json" with { type: "json" };
import { headlineProposals } from "../host/headlines.mjs";
import { createHost } from "./host.mjs";
import plugin from "../dist/plugin.mjs";

const piDurableAdmin = plugin.routes.admin.handler;
const piDurableEditorPanel = plugin.routes["editor/assistant"].handler;
const suggestHeadline = plugin.routes["suggest/headline"].handler;

function findBlocks(blocks, pred, out = []) {
  for (const block of blocks ?? []) {
    if (pred(block)) out.push(block);
    if (block.type === "columns") for (const col of block.columns) findBlocks(col, pred, out);
    if (block.type === "tab") for (const panel of block.panels) findBlocks(panel.blocks, pred, out);
  }
  return out;
}

function baseConnection(overrides = {}) {
  return {
    workerUrl: "https://pi.example.workers.dev",
    model: "test/default-chat",
    workerToken: "tok-123",
    workerBinding: "binding-1234567890123456",
    authorityMode: "propose_with_approval",
    enabledCollections: ["zines"],
    choices: [{
      actor: "u1",
      model: "test/default-chat",
      provider: { scope: "personal", id: "g1", providerId: "test", label: "Test", authType: "api_key" },
    }],
    ...overrides,
  };
}

test("site with neither pages nor posts discovers and saves only its real collections", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [
      { slug: "zines", label: "Zines" },
      { slug: "photo_essays", label: "Photo Essays" },
    ],
  });
  const setup = await piDurableAdmin(route({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(setup).valid, true);
  const forms = findBlocks(setup.blocks, b => b.type === "form" && b.block_id === "pi-connect-form");
  const checkbox = forms[0].fields.find(f => f.action_id === "enabledCollections");
  assert.deepEqual(checkbox.options.map(o => o.value), ["zines", "photo_essays"]);
  assert.doesNotMatch(JSON.stringify(setup), /"pages"|"posts"/);

  const saved = await piDurableAdmin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi.example.workers.dev",
        workerToken: "default",
        authorityMode: "read_only",
        enabledCollections: ["zines", "pages"],
      },
    }),
    ctx,
  );
  assert.equal(validateBlockResponse(saved).valid, true);
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.deepEqual(stored.enabledCollections, ["zines"]);
});

test("new collection added after install appears cleanly without inventing defaults", async () => {
  const liveCollections = [{ slug: "zines", label: "Zines" }];
  const { ctx, route } = createHost({
    role: 50,
    initialConnection: baseConnection({ enabledCollections: ["zines"] }),
    collections: liveCollections,
  });
  ctx.schema.listCollections = async () => [...liveCollections];
  ctx.schema.getCollection = async slug => liveCollections.find(c => c.slug === slug) ?? null;

  liveCollections.push({ slug: "interviews", label: "Interviews" });
  const loaded = await piDurableAdmin(route({ type: "page_load" }), ctx);
  const forms = findBlocks(loaded.blocks, b => b.type === "form" && b.block_id === "pi-collections-form");
  const checkbox = forms[0].fields.find(f => f.action_id === "enabledCollections");
  assert.deepEqual(checkbox.options.map(o => o.value), ["zines", "interviews"]);
  assert.deepEqual(checkbox.initial_value, ["zines"]);

  await piDurableAdmin(
    route({
      type: "form_submit",
      action_id: "save_collections",
      values: { enabledCollections: ["zines", "interviews"] },
    }),
    ctx,
  );
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.deepEqual(stored.enabledCollections, ["zines", "interviews"]);
});

test("empty discovery stays empty while failure or malformed discovery stays unknown and preserves saved choices", async () => {
  // 1. Empty array stays empty — never invents pages/posts.
  const emptyHost = createHost({
    role: 50,
    collections: [],
    initialConnection: baseConnection({ enabledCollections: [] }),
  });
  const emptyPage = await piDurableAdmin(emptyHost.route({ type: "page_load" }), emptyHost.ctx);
  assert.equal(validateBlockResponse(emptyPage).valid, true);
  assert.doesNotMatch(JSON.stringify(emptyPage), /"pages"|"posts"|Pages \(pages\)|Posts \(posts\)/);
  assert.match(JSON.stringify(emptyPage), /No collections found/);

  // 2. Failed / denied / malformed discovery preserves existing saved choices and never invents defaults.
  for (const mode of ["throw", "malformed", "missing"]) {
    const host = createHost({
      role: 50,
      initialConnection: baseConnection({ enabledCollections: ["zines"] }),
    });
    if (mode === "throw") {
      host.ctx.schema.listCollections = async () => { throw new Error("permission denied"); };
    } else if (mode === "malformed") {
      host.ctx.schema.listCollections = async () => [{ slug: "INVALID SLUG!" }];
    } else {
      delete host.ctx.schema;
    }
    const page = await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
    assert.equal(validateBlockResponse(page).valid, true, mode);
    assert.match(JSON.stringify(page), /Collections unavailable/, mode);
    assert.doesNotMatch(JSON.stringify(page), /Pages \(pages\)|Posts \(posts\)/, mode);

    const attemptedSave = await piDurableAdmin(
      host.route({
        type: "form_submit",
        action_id: "save_collections",
        values: { enabledCollections: [] },
      }),
      host.ctx,
    );
    assert.equal(attemptedSave.toast?.type, "error", mode);
    const preserved = JSON.parse(await host.ctx.settings.get("connection"));
    assert.deepEqual(preserved.enabledCollections, ["zines"], mode);
  }
});

test("stale config and legacy missing enabledCollections never turn missing config into access", async () => {
  // Legacy connection without enabledCollections -> defaults to [] (no implicit pages/posts access).
  const legacyHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: {
      workerUrl: "https://pi.example.workers.dev",
      model: "test/default-chat",
      workerToken: "tok-123",
      workerBinding: "binding-1234567890123456",
      authorityMode: "propose_with_approval",
    },
  });
  const legacyPanel = await piDurableEditorPanel(
    legacyHost.route({ type: "panel_load" }, { collection: "pages", id: "p1", locale: "en" }),
    legacyHost.ctx,
  );
  assert.match(JSON.stringify(legacyPanel), /disabled for the \\"pages\\" collection|disabled for the "pages" collection/);

  // Stale saved slug surfaced without offering invented checkbox.
  const staleHost = createHost({
    role: 50,
    collections: [{ slug: "zines", label: "Zines" }],
    initialConnection: baseConnection({ enabledCollections: ["zines", "retired_col"] }),
  });
  const stalePage = await piDurableAdmin(staleHost.route({ type: "page_load" }), staleHost.ctx);
  assert.match(JSON.stringify(stalePage), /retired_col/);
  const forms = findBlocks(stalePage.blocks, b => b.type === "form" && b.block_id === "pi-collections-form");
  const checkbox = forms[0].fields.find(f => f.action_id === "enabledCollections");
  assert.deepEqual(checkbox.options.map(o => o.value), ["zines"]);
  assert.deepEqual(checkbox.initial_value, ["zines"]);
});

test("loss of schema permission or removed collection fails closed in editor panel and suggestHeadline", async () => {
  const host = createHost({
    role: 40,
    collections: [{ slug: "zines", label: "Zines" }],
    initialConnection: baseConnection({ enabledCollections: ["zines"] }),
  });
  // Removed collection -> getCollection returns null.
  host.ctx.schema.getCollection = async () => null;
  const missingPanel = await piDurableEditorPanel(
    host.route({ type: "panel_load" }, { collection: "zines", id: "z1", locale: "en" }),
    host.ctx,
  );
  assert.match(JSON.stringify(missingPanel), /Collection unavailable/);

  const missingSuggest = await suggestHeadline(
    host.route({ requestId: "r1", collection: "zines", field: "title", before: "Old Title" }),
    host.ctx,
  );
  assert.equal(missingSuggest.status, "failed");
  assert.equal(missingSuggest.error, guidance.collectionMissing);
  assert.notEqual(missingSuggest.error, guidance.chooseProvider);

  // Permission denied -> getCollection throws.
  host.ctx.schema.getCollection = async () => { throw new Error("forbidden"); };
  const deniedPanel = await piDurableEditorPanel(
    host.route({ type: "panel_load" }, { collection: "zines", id: "z1", locale: "en" }),
    host.ctx,
  );
  assert.match(JSON.stringify(deniedPanel), /Schema access unavailable/);

  const deniedSuggest = await suggestHeadline(
    host.route({ requestId: "r2", collection: "zines", field: "title", before: "Old Title" }),
    host.ctx,
  );
  assert.equal(deniedSuggest.status, "failed");
  assert.equal(deniedSuggest.error, guidance.schemaUnavailable);
  assert.notEqual(deniedSuggest.error, guidance.chooseProvider);

  // Shared host contract (host/headlines.mjs) preserves both schema errors as confirmed pre-send failures.
  const runHostRequest = async getCollectionImpl => {
    host.ctx.schema.getCollection = getCollectionImpl;
    const rows = new Map();
    const storage = {
      getVersioned: async key => rows.get(key) ?? null,
      compareAndSet: async (key, rev, value) => {
        if ((rows.get(key)?.revision ?? null) !== rev) return { applied: false };
        const revision = String((Number(rev ?? 0)) + 1);
        rows.set(key, { value, revision });
        return { applied: true, revision };
      },
      compareAndDelete: async (key, rev) => {
        if (rows.get(key)?.revision !== rev) return { applied: false };
        return { applied: rows.delete(key) };
      },
    };
    const design = { v: 1, storeId: "s1", owner: "emdash", kind: "entry", id: "z1", revision: "rev-1" };
    const proposals = headlineProposals({
      storeId: "s1",
      actorId: "u1",
      storage,
      authorize: async () => true,
      open: async () => ({ resource: design, base: "base-1", blockKey: "title", field: "title", value: "Old Title" }),
      suggest: input => suggestHeadline(host.route(input), host.ctx),
    });
    return proposals.request({ design, base: "base-1", before: "Old Title", field: "title", blockKey: "title", collection: "zines" });
  };
  await assert.rejects(
    () => runHostRequest(async () => null),
    err => err.status === "failed" && err.message === guidance.collectionMissing,
  );
  await assert.rejects(
    () => runHostRequest(async () => { throw new Error("forbidden"); }),
    err => err.status === "failed" && err.message === guidance.schemaUnavailable,
  );

  // Schema access alone never grants editor panel access to roles below Editor.
  host.ctx.schema.getCollection = async slug => ({ slug, label: "Zines" });
  const lowRole = createHost({
    role: 20,
    collections: [{ slug: "zines", label: "Zines" }],
    initialConnection: baseConnection({ enabledCollections: ["zines"] }),
  });
  lowRole.ctx.schema.getCollection = async slug => ({ slug, label: "Zines" });
  const deniedRole = await piDurableEditorPanel(
    lowRole.route({ type: "panel_load" }, { collection: "zines", id: "z1", locale: "en" }),
    lowRole.ctx,
  );
  assert.match(JSON.stringify(deniedRole), /Permission denied/);

  // Unsupported getCollection never implies authority: disabled collection, read_only, and low role still fail closed.
  const unsupportedLow = createHost({
    role: 20,
    collections: [{ slug: "zines", label: "Zines" }],
    initialConnection: baseConnection({ enabledCollections: ["zines"] }),
  });
  assert.equal(unsupportedLow.ctx.schema.getCollection, undefined);
  assert.match(
    JSON.stringify(await piDurableEditorPanel(unsupportedLow.route({ type: "panel_load" }, { collection: "zines", id: "z1", locale: "en" }), unsupportedLow.ctx)),
    /Permission denied/,
  );
  const unsupportedDisabled = createHost({
    role: 40,
    collections: [{ slug: "zines", label: "Zines" }, { slug: "secret_col", label: "Secret" }],
    initialConnection: baseConnection({ enabledCollections: ["zines"] }),
  });
  assert.match(
    JSON.stringify(await piDurableEditorPanel(unsupportedDisabled.route({ type: "panel_load" }, { collection: "secret_col", id: "s1", locale: "en" }), unsupportedDisabled.ctx)),
    /disabled for the/,
  );
});

test("model-bound system prompt keeps unavailable distinct from empty and omits unrelated or disabled collections", async () => {
  const sendAndCapture = async ({ collections, listImpl, enabledCollections = ["zines"] }) => {
    const captured = [];
    const host = createHost({
      role: 50,
      collections,
      initialConnection: baseConnection({ enabledCollections }),
      httpFetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        captured.push(body);
        return Response.json({
          ok: true,
          binding: body.binding,
          scope: body.scope,
          id: "g1",
          model: "default-chat",
          status: "completed",
          reply: "Ack.",
        });
      },
    });
    if (listImpl) host.ctx.schema.listCollections = listImpl;
    const loaded = await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
    const promptForms = findBlocks(loaded.blocks, b => b.type === "form" && b.block_id === "pi-prompt-form");
    assert.equal(promptForms.length, 1, "expected pi-prompt-form");
    const actionId = promptForms[0].submit.action_id;
    await piDurableAdmin(
      host.route({ type: "form_submit", action_id: actionId, values: { prompt: "Summarize status." } }),
      host.ctx,
    );
    assert.equal(captured.length, 1);
    return captured[0].system;
  };

  const okSystem = await sendAndCapture({
    collections: [
      { slug: "zines", label: "Zines" },
      { slug: "internal_unrelated", label: "Internal" },
    ],
    enabledCollections: ["zines"],
  });
  assert.match(okSystem, /Enabled collections: zines\./);
  assert.doesNotMatch(okSystem, /internal_unrelated|pages|posts/);

  const emptySystem = await sendAndCapture({ collections: [], enabledCollections: [] });
  assert.match(emptySystem, /Enabled collections: \(none - site has no collections\)\./);
  assert.doesNotMatch(emptySystem, /unavailable|pages|posts/);

  const unavailableSystem = await sendAndCapture({
    collections: [{ slug: "zines", label: "Zines" }],
    listImpl: async () => { throw new Error("schema denied"); },
    enabledCollections: ["zines"],
  });
  assert.match(unavailableSystem, /Enabled collections: \(unavailable\)\./);
  assert.doesNotMatch(unavailableSystem, /no collections|zines|pages|posts/);
});

test("discovery outage recovery requires seeing and confirming options in save_connection before enabling any collection", async () => {
  let available = false;
  let liveCollections = [{ slug: "zines", label: "Zines" }, { slug: "essays", label: "Essays" }];
  const host = createHost({ role: 50 });
  host.ctx.schema.listCollections = async () => {
    if (!available) throw new Error("schema outage");
    return [...liveCollections];
  };

  // 1. Admin loads setup page during outage -> no collections assumed or invented.
  const outagePage = await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
  assert.equal(validateBlockResponse(outagePage).valid, true);
  assert.doesNotMatch(JSON.stringify(outagePage), /Pages \(pages\)|Posts \(posts\)/);

  // 2. Discovery recovers -> stale unbound save_connection is rejected without saving or auto-enabling.
  available = true;
  const unconfirmed = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: "save_connection",
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "default", authorityMode: "read_only" },
    }),
    host.ctx,
  );
  assert.equal(validateBlockResponse(unconfirmed).valid, true);
  assert.equal(unconfirmed.toast?.type, "error");
  assert.equal(await host.ctx.settings.get("connection"), null);
  const recoveryForm = findBlocks(unconfirmed.blocks, b => b.type === "form" && b.block_id === "pi-connect-form")[0];
  assert.ok(recoveryForm.submit.action_id.startsWith("save_connection."));
  const recoveryCheckbox = recoveryForm.fields.find(f => f.action_id === "enabledCollections");
  assert.deepEqual(recoveryCheckbox.options.map(o => o.value), ["zines", "essays"]);
  assert.deepEqual(recoveryCheckbox.initial_value, []);

  // 3. Reloading during recovery also keeps zero collections auto-enabled.
  const reloaded = await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
  const reloadedForm = findBlocks(reloaded.blocks, b => b.type === "form" && b.block_id === "pi-connect-form")[0];
  assert.deepEqual(reloadedForm.fields.find(f => f.action_id === "enabledCollections").initial_value, []);

  // 4. Stale confirmation token after collection list changes is rejected without enabling.
  liveCollections = [...liveCollections, { slug: "interviews", label: "Interviews" }];
  const staleSubmit = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: reloadedForm.submit.action_id,
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "default", authorityMode: "read_only", enabledCollections: ["zines"] },
    }),
    host.ctx,
  );
  assert.equal(staleSubmit.toast?.type, "error");
  assert.equal(await host.ctx.settings.get("connection"), null);
  const refreshedForm = findBlocks(staleSubmit.blocks, b => b.type === "form" && b.block_id === "pi-connect-form")[0];
  assert.deepEqual(refreshedForm.fields.find(f => f.action_id === "enabledCollections").options.map(o => o.value), ["zines", "essays", "interviews"]);
  assert.deepEqual(refreshedForm.fields.find(f => f.action_id === "enabledCollections").initial_value, []);

  // 5. Confirmed submit with omitted enabledCollections saves [] (never auto-enables).
  const confirmedEmpty = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: refreshedForm.submit.action_id,
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "default", authorityMode: "read_only" },
    }),
    host.ctx,
  );
  assert.equal(confirmedEmpty.toast?.type, "success");
  const saved = JSON.parse(await host.ctx.settings.get("connection"));
  assert.deepEqual(saved.enabledCollections, []);
});

test("discovery outage recovery requires seeing and confirming options in save_collections before enabling any collection", async () => {
  let available = false;
  let liveCollections = [{ slug: "zines", label: "Zines" }, { slug: "interviews", label: "Interviews" }];
  const host = createHost({ role: 50 });
  host.ctx.schema.listCollections = async () => {
    if (!available) throw new Error("schema outage");
    return [...liveCollections];
  };

  // 1. Setup saved during outage -> enabledCollections is [].
  const setupSaved = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: "save_connection",
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "default", authorityMode: "read_only" },
    }),
    host.ctx,
  );
  assert.equal(setupSaved.toast?.type, "success");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, []);

  // 2. Discovery recovers -> unbound save_collections is rejected without auto-enabling.
  available = true;
  const rejected = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: "save_collections",
      values: { enabledCollections: ["zines"] },
    }),
    host.ctx,
  );
  assert.equal(validateBlockResponse(rejected).valid, true);
  assert.equal(rejected.toast?.type, "error");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, []);
  assert.match(JSON.stringify(rejected), /Review recovered collections/);
  const form = findBlocks(rejected.blocks, b => b.type === "form" && b.block_id === "pi-collections-form")[0];
  assert.ok(form.submit.action_id.startsWith("save_collections."));
  assert.deepEqual(form.fields.find(f => f.action_id === "enabledCollections").initial_value, []);

  // 3. Stale token after collection list changes is rejected.
  liveCollections = [...liveCollections, { slug: "notes", label: "Notes" }];
  const stale = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: form.submit.action_id,
      values: { enabledCollections: ["zines"] },
    }),
    host.ctx,
  );
  assert.equal(stale.toast?.type, "error");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, []);
  const refreshedForm = findBlocks(stale.blocks, b => b.type === "form" && b.block_id === "pi-collections-form")[0];

  // 4. Confirming with current token enables only the selected collection.
  const confirmed = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: refreshedForm.submit.action_id,
      values: { enabledCollections: ["zines"] },
    }),
    host.ctx,
  );
  assert.equal(confirmed.toast?.type, "success");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, ["zines"]);
});

test("post-install custom collection (exhibitions) falls back cleanly to pi-assistant without extra manifest grants", async () => {
  // 1. Verify manifest constraints under EmDash 1.8.0: pi-assistant mounts everywhere with no draft grants;
  //    pi-draft-assistant remains static and does not list exhibitions.
  const rawManifest = await readFile(new URL("../emdash-plugin.jsonc", import.meta.url), "utf8");
  const manifest = JSON.parse(rawManifest);
  const panels = manifest.admin.editorPanels;
  const fallbackPanel = panels.find(p => p.id === "pi-assistant");
  const draftPanel = panels.find(p => p.id === "pi-draft-assistant");
  assert.ok(fallbackPanel && !fallbackPanel.collections && !fallbackPanel.draft);
  assert.ok(draftPanel && Array.isArray(draftPanel.collections) && !draftPanel.collections.includes("exhibitions"));

  // 2. Discover newly added exhibitions after an outage -> recovery requires explicit confirmation before enabling.
  let available = false;
  let modelCalls = 0;
  const schemaGets = [];
  const liveCollections = [{ slug: "exhibitions", label: "Exhibitions" }];
  const host = createHost({
    role: 50,
    initialConnection: baseConnection({ enabledCollections: [] }),
    httpFetch: async () => {
      modelCalls += 1;
      throw new Error("should not call model");
    },
  });
  host.ctx.schema.listCollections = async () => {
    if (!available) throw new Error("schema outage");
    return [...liveCollections];
  };
  host.ctx.schema.getCollection = async slug => {
    schemaGets.push(slug);
    return liveCollections.find(c => c.slug === slug) ?? null;
  };
  host.ctx.content = {
    get: async (col, id) => ({ id, type: col, locale: "en", _rev: "rev-1", data: { title: "Winter Show" } }),
  };

  await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
  available = true;
  const rejected = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: "save_collections",
      values: { enabledCollections: ["exhibitions"] },
    }),
    host.ctx,
  );
  assert.equal(rejected.toast?.type, "error");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, []);
  const form = findBlocks(rejected.blocks, b => b.type === "form" && b.block_id === "pi-collections-form")[0];
  assert.deepEqual(form.fields.find(f => f.action_id === "enabledCollections").options.map(o => o.value), ["exhibitions"]);
  assert.deepEqual(form.fields.find(f => f.action_id === "enabledCollections").initial_value, []);

  const confirmed = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: form.submit.action_id,
      values: { enabledCollections: ["exhibitions"] },
    }),
    host.ctx,
  );
  assert.equal(confirmed.toast?.type, "success");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, ["exhibitions"]);

  // 3. On pi-assistant (no draft object because exhibitions is outside static pi-draft-assistant list):
  //    on-demand getCollection("exhibitions") succeeds, Ask Pi saved-title button is hidden,
  //    and direct ask_pi_title or apply_entry_proposal refuses cleanly with zero model calls or patches.
  const entry = { collection: "exhibitions", id: "ex-1", locale: "en" };
  const panel = await piDurableEditorPanel(host.route({ type: "panel_load" }, entry), host.ctx);
  assert.equal(validateBlockResponse(panel).valid, true);
  assert.deepEqual(schemaGets, ["exhibitions"]);
  assert.equal(
    findBlocks(panel.blocks, b => b.type === "actions").flatMap(b => b.elements).some(el => el.action_id?.startsWith("ask_pi_title.")),
    false,
  );
  assert.equal(panel.patch, undefined);

  const directAsk = await piDurableEditorPanel(
    host.route({ type: "block_action", action_id: "ask_pi_title" }, entry),
    host.ctx,
  );
  assert.equal(directAsk.toast?.type, "error");
  assert.equal(directAsk.patch, undefined);
  assert.equal(modelCalls, 0);

  const directApply = await piDurableEditorPanel(
    host.route({ type: "block_action", action_id: "apply_entry_proposal", value: "prop_missing" }, entry),
    host.ctx,
  );
  assert.equal(directApply.toast?.type, "error");
  assert.equal(directApply.patch, undefined);
  assert.equal(modelCalls, 0);
});

test("existing stored connections and legacy proposals remain compatible after upgrade", async () => {
  const host = createHost({
    role: 50,
    collections: [{ slug: "pages", label: "Pages" }, { slug: "posts", label: "Posts" }],
    // Pre-upgrade connection: explicit enabledCollections, no state:pi-discovery-status record in KV.
    initialConnection: {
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
    },
    // Pre-upgrade legacy pending_proposals key.
    initialProposals: [{
      proposalId: "prop_legacy_1",
      model: "test/default-chat",
      collection: "pages",
      entryId: "p1",
      locale: "en",
      field: "title",
      before: "Old Page Title",
      after: "New Page Title",
      summary: "pages/p1 [en] (title): \"Old Page Title\" -> \"New Page Title\"",
      targetTool: "editor:draft_patch",
      createdAt: "2026-12-01T00:00:00.000Z",
    }],
  });
  host.ctx.schema.getCollection = async slug => ({ slug, label: slug === "pages" ? "Pages" : "Posts" });
  host.ctx.content = {
    get: async (col, id) => ({ id, type: col, locale: "en", _rev: "rev-1", data: { title: "Old Page Title" } }),
  };

  // 1. Existing connection loads without triggering outage-recovery lock and preserves explicit enabledCollections.
  const loaded = await piDurableAdmin(host.route({ type: "page_load" }), host.ctx);
  assert.equal(validateBlockResponse(loaded).valid, true);
  assert.doesNotMatch(JSON.stringify(loaded), /Review recovered collections/);
  const colForm = findBlocks(loaded.blocks, b => b.type === "form" && b.block_id === "pi-collections-form")[0];
  assert.deepEqual(colForm.fields.find(f => f.action_id === "enabledCollections").initial_value, ["pages"]);

  // 2. Existing legacy proposal displays cleanly in the editor panel and can be approved without data loss.
  const entry = { collection: "pages", id: "p1", locale: "en" };
  const draft = { collection: "pages", entryId: "p1", locale: "en", baseRevision: "rev-1", fields: { title: "Old Page Title" } };
  const panel = await piDurableEditorPanel(host.route({ type: "panel_load", draft }, entry), host.ctx);
  assert.equal(validateBlockResponse(panel).valid, true);
  assert.match(JSON.stringify(panel), /Old Page Title/);
  assert.match(JSON.stringify(panel), /New Page Title/);

  const approved = await piDurableEditorPanel(
    host.route({ type: "block_action", action_id: "approve_entry_proposal", value: "prop_legacy_1", draft }, entry),
    host.ctx,
  );
  assert.equal(approved.toast?.type, "success");

  const applied = await piDurableEditorPanel(
    host.route({ type: "block_action", action_id: "apply_entry_proposal", value: "prop_legacy_1", draft }, entry),
    host.ctx,
  );
  assert.deepEqual(applied.patch, {
    type: "editor-draft-patch",
    operations: [{ op: "set", field: "title", value: "New Page Title" }],
  });

  // 3. Updating enabled collections works immediately for an already-healthy pre-upgrade site.
  const updated = await piDurableAdmin(
    host.route({
      type: "form_submit",
      action_id: colForm.submit.action_id,
      values: { enabledCollections: ["pages", "posts"] },
    }),
    host.ctx,
  );
  assert.equal(updated.toast?.type, "success");
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).enabledCollections, ["pages", "posts"]);
});
