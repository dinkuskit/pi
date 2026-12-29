import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { createHost } from "./host.mjs";

const panel = plugin.routes["editor/assistant"].handler;
const instruction = "Keep the season but shorten this.";
const title = "The longest day of Spring";
const reply = "Spring’s longest day";

function fixture() {
  const connection = {
    workerUrl: "https://pi.example.test", workerToken: "fixture", workerBinding: "fixture-binding",
    authorityMode: "propose_with_approval", enabledCollections: ["pages"], model: "fixture/offline",
    choices: ["u1", "u2"].map(actor => ({ actor, model: "fixture/offline",
      provider: { scope: "personal", id: "demo", providerId: "fixture", label: "Local", authType: "api_key" } })),
  };
  const state = { calls: [], reads: 0, reply };
  const host = createHost({ role: 40, initialConnection: connection, httpFetch: async (_, init) => {
    const body = JSON.parse(init.body);
    state.calls.push(body);
    await state.during?.();
    const { binding, scope, id, model } = body;
    return Response.json({ ok: true, binding, scope, id, model, status: state.status ?? "completed", reason: state.reason, reply: state.reply });
  } });
  const { ctx } = host;
  const entry = { collection: "pages", id: "spring", locale: "en", version: 5 };
  const field = { slug: "title", type: "string", label: "Title", required: true };
  const schema = { slug: "pages", titleField: "title", fields: [field] };
  const row = { id: entry.id, type: "pages", locale: "en", version: 5, liveRevisionId: "live", draftRevisionId: "saved",
    data: { title: "Public name", summary: "Not selected" } };
  ctx.schema.getCollection = async () => schema;
  ctx.content = { get: async () => { state.reads++; return row; } };
  const draft = { collection: "pages", entryId: entry.id, locale: "en", baseRevision: "base", fields: { title },
    fieldDefinitions: [{ ...field }] };
  const route = host.route({}, entry);
  route.ui.surface = "content-editor-panel";
  route.ui.extensionId = "pi-page-title";
  async function invoke(input) {
    const snapshot = input.type === "panel_load" ? {} : { draft: { ...draft, invocationId: crypto.randomUUID() } };
    const response = await panel({ ...route, input: { ...input, ...snapshot } }, ctx);
    assert.ok(validateBlockResponse(response).valid);
    assert.equal(response.patch, undefined);
    assert.doesNotMatch(JSON.stringify(response), /approve_entry|apply_entry|Public name|Not selected/);
    return response.blocks;
  }
  const load = () => invoke({ type: "panel_load" });
  const click = blocks => {
    const { action_id, value } = blocks.at(-1).elements[0];
    return invoke({ type: "block_action", action_id, value });
  };
  const select = () => invoke({ type: "block_action", action_id: "select_title" });
  const send = blocks => invoke({ type: "form_submit", action_id: blocks.find(b => b.type === "form").submit.action_id,
    values: { instruction } });
  const configure = patch => ctx.settings.compareAndSet("connection", "1", JSON.stringify({ ...connection, ...patch }));
  const switchModel = () => configure({ choices: connection.choices.map(c => ({ ...c, model: "fixture/other" })) });
  return { state, host, ctx, schema, row, draft, route, entry, invoke, load, click, select, send, configure, switchModel };
}

test("Page-only selector is read-only, no ambient read; the model sees one explicit title and instruction", async () => {
  const manifest = JSON.parse(await readFile("emdash-plugin.jsonc", "utf8"));
  const selector = manifest.admin.editorPanels.find(p => p.id === "pi-page-title");
  assert.deepEqual(selector.collections, ["pages"]);
  assert.deepEqual(selector.draft, { read: { fields: ["title"] } });
  const { state, host, invoke, select, send } = fixture();
  const load = await invoke({ type: "panel_load" });
  assert.match(JSON.stringify(load), /Only Send/);
  assert.equal(state.reads, 0);
  const form = await select();
  assert.equal(state.calls.length, 0);
  assert.ok(form.some(b => b.text === title));
  assert.equal(form.find(b => b.type === "form").fields[0].initial_value, "Make this title clearer and more concise.");
  assert.doesNotMatch(JSON.stringify([...host.kv]), /longest|season|clearer/);
  const results = await Promise.all([send(form), send(form)]);
  assert.equal(state.calls.length, 1);
  const [call] = state.calls;
  assert.deepEqual(JSON.parse(call.prompt), { title, instruction });
  assert.doesNotMatch(JSON.stringify(call), /Not selected|Public name|docsLookup|pages|spring-issue/i);
  assert.doesNotMatch(call.system, /spring|u1|longest|summary/i);
  assert.equal(results.filter(blocks => blocks.some(b => b.text === reply)).length, 1);
  assert.doesNotMatch(JSON.stringify([...host.kv]), /longest|season|clearer/);
  const reload = JSON.stringify(await invoke({ type: "panel_load" }));
  assert.match(reload, /Request completed/);
  assert.doesNotMatch(reload, /longest|season|send_title/);
  await send(form);
  assert.equal(state.calls.length, 1);
});

test("Discard invalidates an outstanding selection without sending or creating a proposal", async () => {
  const fx = fixture();
  const form = await fx.select();
  const { action_id, value } = form.at(-1).elements[0];
  await fx.invoke({ type: "block_action", action_id, value });
  await fx.send(form);
  assert.equal(fx.state.calls.length, 0);
  assert.equal(fx.host.kv.size, 0);
});

const changes = {
  site: fx => { fx.ctx.site.url = "https://other.example.test"; },
  actor: fx => { fx.route.user.id = "u2"; },
  role: fx => { fx.route.user.role = 10; },
  promotion: fx => { fx.route.user.role = 50; },
  surface: fx => { fx.route.ui.surface = "admin-page"; },
  panel: fx => { fx.route.ui.extensionId = "pi-assistant"; },
  collection: fx => { fx.entry.collection = fx.draft.collection = "exhibitions"; },
  entry: fx => { fx.row.id = fx.entry.id = fx.draft.entryId = "poster"; },
  locale: fx => { fx.row.locale = fx.entry.locale = fx.draft.locale = "fr"; },
  version: fx => { fx.row.version = ++fx.entry.version; },
  revision: fx => { fx.draft.baseRevision = "other"; },
  value: fx => { fx.draft.fields.title += "!"; },
  sibling: fx => { fx.draft.fields.summary = "Not selected"; },
  definition: fx => { fx.draft.fieldDefinitions[0].slug = "summary"; },
  scope: fx => fx.configure({ enabledCollections: [] }),
  permission: fx => fx.configure({ authorityMode: "read_only" }),
  destination: fx => fx.configure({ workerBinding: "another-binding" }),
  model: fx => fx.switchModel(),
  schema: fx => { fx.schema.fields[0].validation = { maxLength: 12 }; },
  field: fx => { fx.schema.titleField = "subtitle"; },
  widget: fx => { fx.schema.fields[0].widget = "example:custom"; },
  type: fx => { fx.schema.fields[0].type = "portableText"; },
  saved: fx => { fx.row.draftRevisionId = "superseded"; },
  access: fx => { fx.ctx.content.get = async () => null; },
  replacement: async fx => fx.click(await fx.load()),
  expiry: fx => { [...fx.host.kv.values()][0].value.expires = 1; },
  storage: fx => { fx.ctx.kv.compareAndSet = async () => ({ applied: false }); },
};

test("identity, schema, permissions, selection or draft mismatch prevents dispatch", async () => {
  for (const [name, change] of Object.entries(changes)) {
    const fx = fixture();
    const form = await fx.select();
    await change(fx);
    await fx.send(form);
    assert.equal(fx.state.calls.length, 0, name);
    if (name === "model") {
      const fresh = await fx.select();
      assert.match(JSON.stringify(fresh), /fixture\/other/);
      await fx.send(fresh);
      assert.equal(fx.state.calls[0].model, "other");
    }
  }
});

test("in-flight changes or unusable replies never render as suggestions", async () => {
  for (const name of ["site", "actor", "role", "scope", "permission", "destination", "model", "schema", "type", "saved", "access", "multiline"]) {
    const fx = fixture();
    const form = await fx.select();
    fx.state.during = () => changes[name]?.(fx);
    if (name === "multiline") fx.state.reply += "\nSecond option";
    const blocks = await fx.send(form);
    assert.equal(fx.state.calls.length, 1, name);
    assert.ok(!JSON.stringify(blocks).includes(reply), name);
    assert.doesNotMatch(JSON.stringify([...fx.host.kv]), /longest|season|clearer/);
  }
});

test("failed and uncertain title requests retain safe guidance without exposing partial text or retrying", async () => {
  for (const [status, reason, guidance] of [
    ["failed", "billing", /billing and usage limits/],
    ["failed", "auth", /sign-in under Providers/],
    ["failed", "private-diagnostic", /may have received/],
    ["offline", undefined, /Check before retrying/],
    ["truncated", undefined, /Suggestion unavailable/],
    ["interrupted", undefined, /Suggestion unavailable/],
  ]) {
    const fx = fixture();
    const form = await fx.select();
    Object.assign(fx.state, { status, reason, reply: "partial-title" });
    if (status === "offline") fx.state.during = () => { throw new Error("private-diagnostic"); };
    const rendered = JSON.stringify(await fx.send(form));
    assert.match(rendered, guidance, status);
    assert.doesNotMatch(rendered, /private-diagnostic|partial-title/);
    const recovered = await fx.load();
    assert.match(JSON.stringify(recovered), guidance);
    assert.doesNotMatch(JSON.stringify([...fx.host.kv, ...recovered]), /private-diagnostic|partial-title|longest|season|select_title|send_title/);
    await fx.send(form);
    assert.equal(fx.state.calls.length, 1);
    assert.match(JSON.stringify(await fx.click(recovered)), /select_title/);
    assert.equal(fx.host.kv.size, 0);
  }
});

test("autosave explains an unsent reset and requires explicit fresh selection", async () => {
  const fx = fixture();
  const first = await fx.select();
  await changes.version(fx);
  const reset = await fx.load();
  assert.match(JSON.stringify(reset), /Unsent form reset.*re-enter/);
  assert.doesNotMatch(JSON.stringify(reset), /send_title|longest/);
  const fresh = await fx.click(reset);
  await fx.click(reset); // stale competing reselect
  await fx.click(first); // stale Discard
  await fx.send(first);
  assert.equal(fx.state.calls.length, 0);
  await fx.send(fresh);
  assert.equal(fx.state.calls.length, 1);
});

test("pending survives a competing panel; only the matching acknowledgment clears stale or uncertain delivery", async () => {
  for (const [status, notice] of [["completed", /out of date/], ["offline", /may have received/]]) {
    const fx = fixture();
    const form = await fx.select();
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    fx.state.status = status;
    fx.state.during = () => { waiting.resolve(); return release.promise; };
    const sending = fx.send(form);
    await waiting.promise;
    await changes.version(fx);
    for (const view of [await fx.load(), await fx.select(), await fx.click(form), await fx.send(form)]) {
      assert.match(JSON.stringify(view), /Request pending/);
      assert.doesNotMatch(JSON.stringify(view), /select_title|send_title|ack_title|longest/);
    }
    assert.deepEqual(Object.keys([...fx.host.kv.values()][0].value).sort(), ["expires", "id", "status"]);
    release.resolve();
    assert.match(JSON.stringify(await sending), notice);
    const recovered = await fx.load();
    for (const view of [recovered, await fx.click(form), await fx.select(), await fx.send(form)]) {
      assert.match(JSON.stringify(view), notice);
      assert.doesNotMatch(JSON.stringify(view), /longest|season|select_title|send_title/);
    }
    assert.equal(fx.state.calls.length, 1);
    await fx.click(recovered);
    const fresh = await fx.select();
    await fx.click(recovered);
    await fx.send(form);
    assert.equal(fx.state.calls.length, 1);
    await fx.send(fresh);
    assert.equal(fx.state.calls.length, 2);
  }
});

test("a late completion cannot replace a newer request after pending expiry", async () => {
  const fx = fixture();
  const form = await fx.select();
  fx.state.during = async () => {
    fx.state.during = undefined;
    changes.expiry(fx);
    const fresh = await fx.select();
    fx.state.status = "offline";
    await fx.send(fresh);
    fx.state.status = "completed";
  };
  assert.doesNotMatch(JSON.stringify(await fx.send(form)), /longest|Suggested title/);
  assert.match(JSON.stringify(await fx.load()), /may have received/);
  changes.expiry(fx);
  assert.match(JSON.stringify(await fx.load()), /select_title/);
  assert.equal(fx.state.calls.length, 2);
});

test("recovery is scoped and checks current access; failed deletion never claims success", async () => {
  for (const name of ["site", "actor", "entry", "locale", "role", "scope", "permission", "widget", "access"]) {
    const fx = fixture();
    fx.state.status = "offline";
    const warning = await fx.send(await fx.select());
    await changes[name](fx);
    assert.doesNotMatch(JSON.stringify(await fx.load()), /may have received|ack_title/, name);
    await fx.click(warning);
    assert.equal(fx.host.kv.size, 1, name);
    assert.equal(fx.state.calls.length, 1);
  }
  for (const sent of [true, false]) {
    const fx = fixture();
    const form = await fx.select();
    fx.state.status = "offline";
    const view = sent ? await fx.send(form) : form;
    fx.ctx.kv.compareAndDelete = async () => ({ applied: false });
    const result = JSON.stringify(await fx.click(view));
    assert.doesNotMatch(result, /Discarded|Acknowledged|select_title/);
    assert.match(result, /Reload/);
    assert.equal(fx.host.kv.size, 1);
  }
});
