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

test("ask_pi_title rejects unsaved mismatch, absent field, disconnected provider, actor switch, and read_only honestly; allows blank saved title", async () => {
  let modelCalls = 0;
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
  let savedData = { title: "Saved Title" };
  ctx.content = {
    get: async (col, id) => ({ id, type: col, locale: "en", data: savedData }),
  };
  ctx.schema.getCollection = async slug => ({ slug, label: "Pages" });
  const entry = { collection: "pages", id: "cover-1", locale: "en" };

  const loadAskId = async (userId = "editor-a") => {
    const res = await editorPanel(makeRoute({ type: "panel_load" }, entry, { userId }), ctx);
    return findActions(res.blocks).find(el => el.action_id?.startsWith("ask_pi_title."))?.action_id;
  };

  // 1. Unsaved mismatch (draft differs from saved title).
  const mismatchId = await loadAskId();
  const mismatch = await editorPanel(
    makeRoute({ type: "block_action", action_id: mismatchId, draft: { entryId: "cover-1", collection: "pages", fields: { title: "Unsaved Edit" } } }, entry),
    ctx,
  );
  assert.equal(mismatch.toast?.type, "error");
  assert.match(mismatch.toast.message, /unsaved title edit/i);
  assert.equal(modelCalls, 0);

  // 2. Absent title field on entry.
  savedData = { essay_plate: "plate.jpg" };
  const absentId = await loadAskId();
  const absent = await editorPanel(
    makeRoute({ type: "block_action", action_id: absentId, draft: { entryId: "cover-1", collection: "pages", fields: { essay_plate: "plate.jpg" } } }, entry),
    ctx,
  );
  assert.equal(absent.toast?.type, "error");
  assert.match(absent.toast.message, /does not have a saved title field/i);
  assert.equal(modelCalls, 0);

  // 3. Actor switch (Editor A's action_id submitted by Editor B).
  savedData = { title: "Saved Title" };
  const actorAId = await loadAskId("editor-a");
  const switched = await editorPanel(
    makeRoute({ type: "block_action", action_id: actorAId, draft: { entryId: "cover-1", collection: "pages", fields: { title: "Saved Title" } } }, entry, { userId: "editor-b" }),
    ctx,
  );
  assert.equal(switched.toast?.type, "error");
  assert.equal(modelCalls, 0);

  // 4. Blank saved title ("") is distinct from absent field and sends "(empty)".
  savedData = { title: "" };
  const blankId = await loadAskId();
  const blank = await editorPanel(
    makeRoute({ type: "block_action", action_id: blankId, draft: { entryId: "cover-1", collection: "pages", fields: { title: "" } } }, entry),
    ctx,
  );
  assert.equal(blank.toast?.type, "success");
  assert.equal(modelCalls, 1);

  // 5. Disconnected provider (no choice for actor) fails honestly.
  savedData = { title: "Saved Title" };
  const discId = await loadAskId("editor-b");
  const disc = await editorPanel(
    makeRoute({ type: "block_action", action_id: discId, draft: { entryId: "cover-1", collection: "pages", fields: { title: "Saved Title" } } }, entry, { userId: "editor-b" }),
    ctx,
  );
  assert.equal(disc.toast?.type, "error");
  assert.match(disc.toast.message, /Connect a provider/i);
  assert.equal(modelCalls, 1);

  // 6. Read-only mode hides the button and refuses direct action submission.
  const roHost = createHost({
    role: 40,
    collections: [{ slug: "pages", label: "Pages" }],
    initialConnection: makeConnection({ authorityMode: "read_only" }),
  });
  const roLoad = await editorPanel(makeRoute({ type: "panel_load" }, entry), roHost.ctx);
  assert.equal(findActions(roLoad.blocks).some(el => el.action_id?.startsWith("ask_pi_title.")), false);
  const roAttempt = await editorPanel(
    makeRoute({ type: "block_action", action_id: mismatchId, draft: { entryId: "cover-1", collection: "pages", fields: { title: "Saved Title" } } }, entry),
    roHost.ctx,
  );
  assert.equal(roAttempt.toast?.type, "error");
});
