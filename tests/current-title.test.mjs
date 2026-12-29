import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { BridgeBudgetExhaustedError, createBridgeBudget } from "../src/bridge-budget.ts";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { createHost } from "./host.mjs";

const panel = plugin.routes["editor/assistant"].handler;
const instruction = "Keep the season but shorten this.";
const title = "The longest day of Spring";
const reply = "Spring’s longest day";
const formOf = blocks => blocks.find(b => b.type === "form");
const base = row => btoa(`${row.version}:${row.updatedAt}`);
function autosave({ row, entry, draft }) {
  row.version = ++entry.version;
  row.updatedAt = `2026-01-01T00:00:0${row.version}.000Z`;
  row.draftRevisionId = `saved-${row.version}`;
  draft.baseRevision = base(row);
}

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
    updatedAt: "2026-01-01T00:00:05.000Z", data: { title: "Public name", summary: "Not selected" } };
  ctx.schema.getCollection = async () => schema;
  ctx.content = { get: async () => {
    state.reads++;
    if (state.readError) throw Error("offline");
    return row;
  } };
  const draft = { collection: "pages", entryId: entry.id, locale: "en", baseRevision: base(row), fields: { title },
    fieldDefinitions: [{ ...field }] };
  const route = host.route({}, entry);
  route.ui.surface = "content-editor-panel";
  route.ui.extensionId = "pi-page-title";
  async function invoke(input, handler = panel) {
    const snapshot = input.type === "panel_load" ? {} : { draft: { ...draft, invocationId: crypto.randomUUID() } };
    const response = await handler({ ...route, input: { ...input, ...snapshot } }, ctx);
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
  const select = blocks => invoke({ type: "block_action", action_id: "select_title",
    value: blocks?.flatMap(b => b.elements ?? []).find(b => b.action_id === "select_title")?.value });
  const send = (blocks, text = instruction, handler = panel) => invoke({ type: "form_submit", action_id: formOf(blocks).submit.action_id,
    block_id: formOf(blocks).block_id, values: { instruction: text } }, handler);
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

// Node strips TS but doesn't map the source's relative .js imports to .ts.
// Load the internal handler to exercise a partially spent invocation without
// an override in the shipped route. Selection, replay and recovery use dist.
async function titleSource() {
  const hooks = registerHooks({ resolve(id, ctx, next) {
    return next(id.startsWith(".") && id.endsWith(".js") ? id.slice(0, -3) + ".ts" : id, ctx);
  } });
  try { return (await import("../src/admin.ts")).currentTitlePanel; }
  finally { hooks.deregister(); }
}

const recheck = ["content.get", "schema.getCollection", "settings.getVersioned"];
const preflight = ["settings.getVersioned", "schema.getCollection", "kv.getVersioned", ...recheck];
const fullSend = [...preflight, "kv.compareAndSet", "http.fetch", ...recheck, "kv.compareAndSet"];
function traceHost(t, ctx) {
  const trace = [];
  for (const area of ["settings", "schema", "kv", "content", "http", "log"]) {
    for (const [method, fn] of Object.entries(ctx[area])) {
      t.mock.method(ctx[area], method, function (...args) {
        trace.push(`${area}.${method}`);
        return fn.apply(this, args);
      });
    }
  }
  return trace;
}

async function spentInvocation(t, prior, beforeTrace) {
  const handle = await titleSource();
  const fx = fixture();
  const form = await fx.select();
  beforeTrace?.(fx.ctx);
  const trace = traceHost(t, fx.ctx);
  const budget = createBridgeBudget(fx.ctx);
  // Lost conditional writes cost a call each, even though none took effect.
  for (let i = 0; i < prior; i++) {
    assert.equal((await budget.ctx.kv.compareAndSet("other", "lost", {})).applied, false);
  }
  const send = async () => {
    const blocks = await fx.send(form, instruction, route => handle(route, budget));
    assert.equal(budget.reserved(), 0);
    assert.equal(budget.spent(), trace.length);
    assert.ok(trace.length <= 30);
    return blocks;
  };
  return { fx, form, trace, budget, send };
}

test("Page title Send fits exactly at call 30 including rechecks and the terminal receipt", async t => {
  const { fx, form, trace, budget, send } = await spentInvocation(t, 18);
  let held;
  fx.state.during = () => { held = budget.reserved(); };
  assert.ok((await send()).some(b => b.text === reply));
  assert.equal(held, 4);
  assert.equal(budget.spent(), 30);
  assert.deepEqual(trace.slice(18), fullSend);
  trace.length = 0;
  assert.match(JSON.stringify(await fx.send(form)), /Request completed/);
  assert.deepEqual(trace, preflight);
  assert.equal(fx.state.calls.length, 1);
});

test("one call short refuses before pending or billing; only a new explicit Send dispatches", async t => {
  const { fx, form, trace, send } = await spentInvocation(t, 19);
  const selected = structuredClone(fx.host.kv);
  const refused = await send();
  assert.match(JSON.stringify(refused), /No model request was sent/);
  assert.doesNotMatch(JSON.stringify(refused), /season|longest|initial_value/);
  assert.equal(formOf(refused).block_id, formOf(form).block_id);
  assert.deepEqual(trace.slice(19), preflight);
  assert.deepEqual(fx.host.kv, selected);
  assert.equal(fx.state.calls.length, 0);
  trace.length = 0;
  assert.ok((await fx.send(refused)).some(b => b.text === reply));
  assert.deepEqual(trace, fullSend);
  assert.equal(fx.state.calls.length, 1);
});

test("boundary outcomes survive reload and replay without redispatch, including failed reads and fetch", async t => {
  for (const mode of ["changed", "read-error", "uncertain"]) {
    const { fx, form, trace, send } = await spentInvocation(t, 18);
    const uncertain = mode === "uncertain";
    fx.state.during = () => {
      if (uncertain) throw Error("offline");
      if (mode === "changed") autosave(fx);
      else fx.state.readError = true;
    };
    const view = await send();
    fx.state.readError = false;
    assert.deepEqual(trace.slice(18), uncertain ? [...preflight, "kv.compareAndSet", "http.fetch", "kv.compareAndSet"] : fullSend);
    trace.length = 0;
    const recovered = await fx.load();
    const replay = await fx.send(form);
    for (const blocks of [view, recovered, replay]) {
      assert.match(JSON.stringify(blocks), uncertain ? /may have received/ : /out of date/);
      assert.doesNotMatch(JSON.stringify(blocks), /longest|season|send_title/);
    }
    await fx.click(recovered);
    assert.deepEqual(trace, [...preflight, ...preflight, ...preflight, "kv.compareAndDelete"]);
    assert.equal(fx.host.kv.size, 0);
    assert.equal(fx.state.calls.length, 1);
  }
});

test("a failed terminal write withholds the answer and leaves pending rather than retrying", async t => {
  const { fx, form, trace, send } = await spentInvocation(t, 18, ({ kv }) => {
    const write = kv.compareAndSet;
    kv.compareAndSet = async (...args) => {
      if (args[2].status === "completed") throw Error("offline");
      return write(...args);
    };
  });
  const view = JSON.stringify(await send());
  assert.deepEqual(trace.slice(18), fullSend);
  assert.match(view, /could not be confirmed/);
  assert.doesNotMatch(view, /Suggested title|longest/);
  assert.match(JSON.stringify(await fx.send(form)), /Request pending/);
  assert.equal(fx.state.calls.length, 1);
});

test("Page title does not swallow bridge exhaustion or retry a lost outcome write", async () => {
  const fx = fixture();
  const form = await fx.select();
  const exhausted = new BridgeBudgetExhaustedError("injected", { spent: 30, limit: 30, reserved: 0, scope: "test" });
  let attempts = 0;
  fx.state.during = () => { fx.ctx.kv.compareAndSet = async () => { attempts++; throw exhausted; }; };
  await assert.rejects(fx.send(form), err => err === exhausted);
  assert.match(JSON.stringify(await fx.send(form)), /Request pending/);
  assert.equal(attempts, 1);
  assert.equal(fx.state.calls.length, 1);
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
  replacement: async fx => fx.select(await fx.load()),
  ambiguous: fx => { fx.schema.fields.push({ ...fx.schema.fields[0] }); },
  rollback: fx => { fx.row.version = --fx.entry.version; fx.draft.baseRevision = base(fx.row); },
  publication: fx => { autosave(fx); fx.row.liveRevisionId = "new-publication"; },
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

test("autosaves re-render the same empty form shell; only an exact fresh snapshot can send once", async () => {
  const fx = fixture();
  const first = await fx.select();
  const shell = structuredClone(formOf(first));
  delete shell.fields[0].initial_value;
  const text = "  café 🌱  春 e\u0301   ";
  for (let i = 0; i < 3; i++) {
    autosave(fx);
    const blocks = await fx.load();
    assert.deepEqual(formOf(blocks), shell);
    assert.ok(blocks[0].text.includes(`v${fx.row.version}`));
    assert.doesNotMatch(JSON.stringify(blocks), /longest|clearer|initial_value/);
  }
  assert.equal(fx.state.calls.length, 0);
  const other = await fx.load();
  await Promise.all([fx.send(first, text), fx.send(other, text)]);
  assert.deepEqual(fx.state.calls.map(c => JSON.parse(c.prompt)), [{ title, instruction: text }]);
  assert.doesNotMatch(JSON.stringify([...fx.host.kv]), /longest|café|春/);
});

test("changed title requires fresh selection; review and reselection keep the form but rotate Send", async () => {
  const fx = fixture();
  const first = await fx.select();
  fx.draft.fields.title += "!";
  autosave(fx);
  const review = await fx.send(first);
  assert.match(JSON.stringify(review), /Title changed/);
  assert.doesNotMatch(JSON.stringify(review), /longest|season|initial_value/);
  assert.deepEqual(formOf(review), formOf(await fx.load()));
  fx.draft.fields.title = title;
  await fx.send(first); // undo cannot bypass review
  fx.draft.fields.title = "A different day";
  const fresh = await fx.select(review);
  assert.ok(fresh.some(b => b.text === fx.draft.fields.title));
  assert.equal(formOf(fresh).block_id, formOf(first).block_id);
  assert.notEqual(formOf(fresh).submit.action_id, formOf(first).submit.action_id);
  assert.ok(!("initial_value" in formOf(fresh).fields[0]));
  await fx.select(review); // stale competing reselect
  await fx.click(first); // stale Discard
  await fx.send(first);
  assert.equal(fx.state.calls.length, 0);
  await fx.send(fresh);
  assert.deepEqual(fx.state.calls.map(c => JSON.parse(c.prompt)), [{ title: "A different day", instruction }]);
});

test("loads and reselection fail closed on lost context; a new context cannot inherit a form key", async () => {
  for (const name of ["site", "actor", "entry", "locale", "role", "promotion", "scope", "permission", "model", "schema", "access", "saved", "publication"]) {
    const fx = fixture();
    const form = await fx.select();
    await changes[name](fx);
    assert.ok(!formOf(await fx.load()), name);
    assert.ok(!formOf(await fx.select(form)), name);
    if (["site", "actor", "entry", "locale", "model"].includes(name)) {
      const fresh = await fx.select();
      assert.notEqual(formOf(fresh).block_id, formOf(form).block_id);
      await fx.send(form);
    }
    assert.equal(fx.state.calls.length, 0, name);
  }
});

test("reselection itself rechecks access and base; a further edit still needs another review", async () => {
  for (const name of ["role", "permission", "model", "access", "revision", "publication", "schema"]) {
    const fx = fixture();
    const first = await fx.select();
    await changes[name](fx);
    assert.ok(!formOf(await fx.select(first)), name);
    assert.equal(fx.state.calls.length, 0, name);
  }
  const fx = fixture();
  const first = await fx.select();
  fx.draft.fields.title += "!";
  const next = await fx.select(first);
  fx.draft.fields.title += "?";
  assert.match(JSON.stringify(await fx.send(next)), /Title changed/);
  assert.equal(fx.state.calls.length, 0);
});

test("invalid instructions keep an empty shell without echo or persistence", async () => {
  const fx = fixture();
  const first = await fx.select();
  for (const text of ["", "   ", "Canary\nsecond line", "Canary".repeat(26)]) {
    const view = await fx.send(first, text);
    assert.equal(formOf(view).block_id, formOf(first).block_id);
    assert.doesNotMatch(JSON.stringify([view, ...fx.host.kv]), /initial_value|Canary|longest/);
  }
  assert.equal(fx.state.calls.length, 0);
});

test("a stale base, wrong form, changed definition or extra value cannot ride a version bump", async () => {
  for (const change of ["base", "block", "field", "extra"]) {
    const fx = fixture();
    const form = formOf(await fx.select());
    const old = fx.draft.baseRevision;
    autosave(fx);
    if (change === "base") fx.draft.baseRevision = old;
    if (change === "field") fx.draft.fieldDefinitions[0].required = false;
    await fx.invoke({ type: "form_submit", action_id: form.submit.action_id,
      block_id: change === "block" ? "other" : form.block_id,
      values: { instruction, ...(change === "extra" ? { sibling: "unexpected" } : {}) } });
    assert.equal(fx.state.calls.length, 0, change);
  }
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
    autosave(fx);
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
