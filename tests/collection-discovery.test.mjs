import assert from "node:assert/strict";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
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

  // Permission denied -> getCollection throws.
  host.ctx.schema.getCollection = async () => { throw new Error("forbidden"); };
  const deniedPanel = await piDurableEditorPanel(
    host.route({ type: "panel_load" }, { collection: "zines", id: "z1", locale: "en" }),
    host.ctx,
  );
  assert.match(JSON.stringify(deniedPanel), /Schema access unavailable/);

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
