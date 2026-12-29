import assert from "node:assert/strict";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { createHost } from "./host.mjs";
import plugin from "../dist/plugin.mjs";

const editorPanel = plugin.routes["editor/assistant"].handler;

function findActions(blocks, out = []) {
  for (const block of blocks ?? []) {
    if (block.type === "actions") out.push(...block.elements);
    if (block.type === "columns") for (const col of block.columns) findActions(col, out);
    if (block.type === "tab") for (const panel of block.panels) findActions(panel.blocks, out);
  }
  return out;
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
      actor: "editor-a",
      model: "test/default-chat",
      provider: { scope: "personal", id: "g1", providerId: "test", label: "Test", authType: "api_key" },
    }],
    ...overrides,
  };
}

function makeRoute(input, entry, { userId = "editor-a", role = 40 } = {}) {
  return {
    input,
    ui: { surface: "editor-panel", locale: "en", direction: "ltr", entry },
    user: { id: userId, email: `${userId}@example.test`, name: userId, role, createdAt: "" },
    request: { url: "https://site.example.test/_emdash/api/plugins/dinkus-pi/editor/assistant", method: "POST", headers: {} },
  };
}

test("ask_pi_title creates a WAITING_FOR_HUMAN title proposal with zero retyping, sends only saved title, and applies draft patch after approval", async () => {
  const sentPrompts = [];
  const { ctx } = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentPrompts.push(body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        id: "g1",
        model: "default-chat",
        status: "completed",
        reply: "Issue 01: Salt, Fog & Signal",
        responseModel: "default-chat",
      });
    },
  });
  ctx.content = {
    get: async (col, id) => ({
      id,
      type: col,
      locale: "en",
      _rev: "rev-1",
      data: { title: "Issue 01: Salt & Signal", internal_notes: "SECRET_NOTE" },
    }),
  };
  ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });

  const entry = { collection: "pages", id: "cover-1", locale: "en" };
  const draft = {
    collection: "pages",
    entryId: "cover-1",
    locale: "en",
    baseRevision: "rev-1",
    invocationId: "inv-1",
    fields: { title: "Issue 01: Salt & Signal" },
    fieldDefinitions: [{ slug: "title", type: "string" }],
  };

  // 1. Load panel and grab the minted single-use ask_pi_title action_id.
  const loaded = await editorPanel(makeRoute({ type: "panel_load", draft }, entry), ctx);
  assert.equal(validateBlockResponse(loaded).valid, true);
  const askButton = findActions(loaded.blocks).find(el => el.action_id?.startsWith("ask_pi_title."));
  assert.ok(askButton, "expected Ask Pi about saved title button");
  // Ordinary panel note must not claim durable selected-title host execution.
  assert.doesNotMatch(JSON.stringify(loaded.blocks), /@dinkuskit\/pi\/host\/selected-title/);
  assert.match(JSON.stringify(loaded.blocks), /EmDash retains Save Draft and Publish\./);

  // 2. Click Ask Pi -> proposes single title change without retyping; model sees ONLY saved title.
  const asked = await editorPanel(makeRoute({ type: "block_action", action_id: askButton.action_id, draft }, entry), ctx);
  assert.equal(validateBlockResponse(asked).valid, true);
  assert.equal(asked.toast?.type, "success");
  assert.equal(asked.patch, undefined);
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0].prompt, "Issue 01: Salt & Signal");
  assert.doesNotMatch(JSON.stringify(sentPrompts[0]), /SECRET_NOTE/);

  // 3. Double-submit of the same ask_pi_title token fails closed (no second model call).
  const dup = await editorPanel(makeRoute({ type: "block_action", action_id: askButton.action_id, draft }, entry), ctx);
  assert.equal(dup.toast?.type, "error");
  assert.equal(sentPrompts.length, 1);

  // 4. Approve then Apply emits editor-draft-patch for title only.
  const approveBtn = findActions(asked.blocks).find(el => el.action_id === "approve_entry_proposal");
  assert.ok(approveBtn);
  const approved = await editorPanel(makeRoute({ type: "block_action", action_id: "approve_entry_proposal", value: approveBtn.value, draft }, entry), ctx);
  assert.equal(approved.patch, undefined);

  const applied = await editorPanel(makeRoute({ type: "block_action", action_id: "apply_entry_proposal", value: approveBtn.value, draft }, entry), ctx);
  assert.deepEqual(applied.patch, {
    type: "editor-draft-patch",
    operations: [{ op: "set", field: "title", value: "Issue 01: Salt, Fog & Signal" }],
  });
});

test("ask_pi_title hides button when unsupported and rejects direct POST for missing reader, mismatch, locale, revision, destination, disabled collection, and read_only; allows blank saved title", async () => {
  let modelCalls = 0;
  let savedEntry = { id: "cover-1", type: "pages", locale: "en", _rev: "rev-1", data: { title: "Saved Title" } };
  let readThrows = false;
  const { ctx } = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection(),
    httpFetch: async (_url, init) => {
      modelCalls += 1;
      const body = JSON.parse(init.body);
      return Response.json({ ok: true, binding: body.binding, scope: body.scope, id: "g1", model: "default-chat", status: "completed", reply: "Fresh Working Title" });
    },
  });
  ctx.content = {
    get: async () => {
      if (readThrows) throw new Error("read denied");
      return savedEntry;
    },
  };
  ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  const entry = { collection: "pages", id: "cover-1", locale: "en" };
  const matchingDraft = (overrides = {}) => ({
    collection: "pages",
    entryId: "cover-1",
    locale: "en",
    baseRevision: "rev-1",
    fields: { title: "Saved Title" },
    ...overrides,
  });

  const loadPanel = (draft, userId = "editor-a", hostCtx = ctx, targetEntry = entry) =>
    editorPanel(makeRoute({ type: "panel_load", ...(draft !== undefined ? { draft } : {}) }, targetEntry, { userId }), hostCtx);
  const hasAskButton = res => findActions(res.blocks).some(el => el.action_id?.startsWith("ask_pi_title."));
  const loadAskId = async (draft = matchingDraft(), userId = "editor-a") =>
    findActions((await loadPanel(draft, userId)).blocks).find(el => el.action_id?.startsWith("ask_pi_title."))?.action_id;

  // Mint a valid token while everything matches so we can also test direct POST fail-closed paths.
  const validToken = await loadAskId();
  assert.ok(validToken, "expected valid ask_pi_title button when all guards pass");

  // 1. Missing ctx.content.get hides button AND rejects direct POST.
  const noReaderHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection(),
  });
  noReaderHost.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  assert.equal(hasAskButton(await loadPanel(matchingDraft(), "editor-a", noReaderHost.ctx)), false);
  const noReaderPost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    noReaderHost.ctx,
  );
  assert.equal(noReaderPost.toast?.type, "error");
  assert.match(noReaderPost.toast.message, /unavailable/i);
  assert.equal(modelCalls, 0);

  // 2. Missing draft hides button AND rejects direct POST.
  assert.equal(hasAskButton(await loadPanel(undefined)), false);
  const noDraftPost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken }, entry),
    ctx,
  );
  assert.equal(noDraftPost.toast?.type, "error");
  assert.equal(modelCalls, 0);

  // 3. Unsaved mismatch hides button AND rejects direct POST.
  const unsavedDraft = matchingDraft({ fields: { title: "Unsaved Edit" } });
  assert.equal(hasAskButton(await loadPanel(unsavedDraft)), false);
  const mismatch = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: unsavedDraft }, entry),
    ctx,
  );
  assert.equal(mismatch.toast?.type, "error");
  assert.match(mismatch.toast.message, /unsaved title edit/i);
  assert.equal(modelCalls, 0);

  // 4. Absent title field hides button AND rejects direct POST.
  savedEntry = { id: "cover-1", type: "pages", locale: "en", _rev: "rev-1", data: { essay_plate: "plate.jpg" } };
  const absentDraft = matchingDraft({ fields: { essay_plate: "plate.jpg" } });
  assert.equal(hasAskButton(await loadPanel(absentDraft)), false);
  const absent = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: absentDraft }, entry),
    ctx,
  );
  assert.equal(absent.toast?.type, "error");
  assert.match(absent.toast.message, /does not have a saved title field/i);
  assert.equal(modelCalls, 0);

  // 5. Locale mismatch hides button AND rejects direct POST.
  savedEntry = { id: "cover-1", type: "pages", locale: "fr", _rev: "rev-1", data: { title: "Saved Title" } };
  assert.equal(hasAskButton(await loadPanel(matchingDraft())), false);
  const badLocale = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    ctx,
  );
  assert.equal(badLocale.toast?.type, "error");
  assert.match(badLocale.toast.message, /locale/i);
  assert.equal(modelCalls, 0);

  // 6. Revision mismatch hides button AND rejects direct POST.
  savedEntry = { id: "cover-1", type: "pages", locale: "en", _rev: "rev-2", data: { title: "Saved Title" } };
  assert.equal(hasAskButton(await loadPanel(matchingDraft({ baseRevision: "rev-1" }))), false);
  const badRev = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft({ baseRevision: "rev-1" }) }, entry),
    ctx,
  );
  assert.equal(badRev.toast?.type, "error");
  assert.match(badRev.toast.message, /revision/i);
  assert.equal(modelCalls, 0);

  // 7. Unreadable entry (throws) hides button AND rejects direct POST.
  readThrows = true;
  assert.equal(hasAskButton(await loadPanel(matchingDraft())), false);
  const unreadablePost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    ctx,
  );
  assert.equal(unreadablePost.toast?.type, "error");
  assert.equal(modelCalls, 0);
  readThrows = false;

  // 8. Unsupported schema.getCollection hides button AND rejects direct POST.
  savedEntry = { id: "cover-1", type: "pages", locale: "en", _rev: "rev-1", data: { title: "Saved Title" } };
  const origGetCollection = ctx.schema.getCollection;
  delete ctx.schema.getCollection;
  assert.equal(hasAskButton(await loadPanel(matchingDraft())), false);
  const noSchemaPost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    ctx,
  );
  assert.equal(noSchemaPost.toast?.type, "error");
  assert.equal(modelCalls, 0);
  ctx.schema.getCollection = origGetCollection;

  // 9. Actor switch (Editor A's action_id submitted by Editor B) and disconnected provider hides button.
  assert.equal(hasAskButton(await loadPanel(matchingDraft(), "editor-b")), false);
  const switched = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry, { userId: "editor-b" }),
    ctx,
  );
  assert.equal(switched.toast?.type, "error");
  assert.equal(modelCalls, 0);

  // 10. Read-only mode hides button and refuses direct action submission.
  const roHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection({ authorityMode: "read_only" }),
  });
  roHost.ctx.content = { get: async () => savedEntry };
  roHost.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  assert.equal(hasAskButton(await loadPanel(matchingDraft(), "editor-a", roHost.ctx)), false);
  const roAttempt = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    roHost.ctx,
  );
  assert.equal(roAttempt.toast?.type, "error");
  assert.equal(modelCalls, 0);

  // 11. Disabled collection hides button and rejects direct POST.
  const disabledHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection({ enabledCollections: [] }),
  });
  disabledHost.ctx.content = { get: async () => savedEntry };
  disabledHost.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  assert.equal(hasAskButton(await loadPanel(matchingDraft(), "editor-a", disabledHost.ctx)), false);
  const disabledPost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    disabledHost.ctx,
  );
  assert.match(JSON.stringify(disabledPost.blocks), /disabled for the/i);
  assert.equal(hasAskButton(disabledPost), false);
  assert.equal(modelCalls, 0);

  // 11b. Non-HTTPS workerUrl hides button and rejects direct POST.
  const httpHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection({ workerUrl: "http://insecure.example.test" }),
  });
  httpHost.ctx.content = { get: async () => savedEntry };
  httpHost.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  assert.equal(hasAskButton(await loadPanel(matchingDraft(), "editor-a", httpHost.ctx)), false);
  const httpPost = await editorPanel(
    makeRoute({ type: "block_action", action_id: validToken, draft: matchingDraft() }, entry),
    httpHost.ctx,
  );
  assert.equal(hasAskButton(httpPost), false);
  assert.equal(modelCalls, 0);

  // 12. Blank saved title ("") is distinct from absent field and sends "(empty)".
  savedEntry = { id: "cover-1", type: "pages", locale: "en", _rev: "rev-1", data: { title: "" } };
  const blankDraft = matchingDraft({ fields: { title: "" } });
  const blankId = await loadAskId(blankDraft);
  assert.ok(blankId);
  const blank = await editorPanel(
    makeRoute({ type: "block_action", action_id: blankId, draft: blankDraft }, entry),
    ctx,
  );
  assert.equal(blank.toast?.type, "success");
  assert.equal(modelCalls, 1);
});

test("ask_pi_title discards in-flight suggestion when title, _rev, locale, collection enablement, authority, or destination changes during model turn", async () => {
  const updateConnection = async (host, patch) => {
    const existing = await host.ctx.settings.getVersioned("connection");
    const cur = JSON.parse(existing.value);
    const res = await host.ctx.settings.compareAndSet("connection", existing.revision, JSON.stringify({ ...cur, ...patch }));
    assert.equal(res.applied, true);
  };
  const cases = [
    {
      name: "saved title changed",
      mutate: state => { state.entry = { ...state.entry, data: { title: "Updated Title" } }; },
    },
    {
      name: "saved _rev changed",
      mutate: state => { state.entry = { ...state.entry, _rev: "rev-2" }; },
    },
    {
      name: "saved revision changed",
      initialEntry: { id: "cover-1", type: "pages", locale: "en", revision: "r1", data: { title: "Original Title" } },
      draftRevision: "r1",
      mutate: state => { state.entry = { ...state.entry, revision: "r2" }; },
    },
    {
      name: "saved locale changed",
      mutate: state => { state.entry = { ...state.entry, locale: "es" }; },
    },
    {
      name: "collection disabled",
      mutate: (_state, host) => updateConnection(host, { enabledCollections: [] }),
    },
    {
      name: "authority downgraded to read_only",
      mutate: (_state, host) => updateConnection(host, { authorityMode: "read_only" }),
    },
    {
      name: "provider destination changed",
      mutate: (_state, host) => updateConnection(host, {
        choices: [{
          actor: "editor-a",
          model: "test/other-model",
          provider: { scope: "personal", id: "g2", providerId: "test", label: "Test", authType: "api_key" },
        }],
      }),
    },
    {
      name: "schema access lost",
      mutate: (_state, host) => { host.ctx.schema.getCollection = async () => null; },
    },
  ];

  for (const tc of cases) {
    const state = {
      entry: tc.initialEntry ?? { id: "cover-1", type: "pages", locale: "en", _rev: "rev-1", data: { title: "Original Title" } },
    };
    const host = createHost({
      role: 40,
      collections: [{ slug: "pages", label: "Pages" }],
      initialConnection: makeConnection(),
      httpFetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        await tc.mutate(state, host);
        return Response.json({
          ok: true,
          binding: body.binding,
          scope: body.scope,
          id: "g1",
          model: "default-chat",
          status: "completed",
          reply: "Stale Suggestion Should Not Persist",
        });
      },
    });
    host.ctx.content = { get: async () => state.entry };
    host.ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
    const entry = { collection: "pages", id: "cover-1", locale: "en" };
    const draft = { collection: "pages", entryId: "cover-1", locale: "en", baseRevision: tc.draftRevision ?? "rev-1", fields: { title: "Original Title" } };

    const loaded = await editorPanel(makeRoute({ type: "panel_load", draft }, entry), host.ctx);
    const askButton = findActions(loaded.blocks).find(el => el.action_id?.startsWith("ask_pi_title."));
    assert.ok(askButton, tc.name);

    const res = await editorPanel(makeRoute({ type: "block_action", action_id: askButton.action_id, draft }, entry), host.ctx);
    assert.equal(res.toast?.type, "error", tc.name);
    assert.match(res.toast.message, /discarded/i, tc.name);
    assert.equal(res.patch, undefined, tc.name);
    const ledger = await host.ctx.kv.get("proposal_ledger");
    assert.equal(ledger?.pending?.length ?? 0, 0, `${tc.name}: expected zero stored proposals`);
  }
});
