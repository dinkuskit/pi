import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNoteTools, permits } from "./fixtures/tool-execution/tool-execution.ts";

const read = "studio-notes__read_note";
const propose = "studio-notes__propose_title";
const selected = { site: "local-site", actor: "local-editor", id: "note-1", revision: "r1" };
const note = { id: "note-1", revision: "r1", title: "First light" };
const change = { ...note, title: "Morning light" };
const proposal = { ...change, previousTitle: note.title };
const call = (name, args) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const check = () => call(read, { id: note.id });
const suggest = () => call(propose, change);
const finish = () => fauxAssistantMessage("Finished.");
const input = { type: "input", content: "Check the selection and suggest a title.", requestId: "one" };
const deadline = () => withAbortSignal(AbortSignal.timeout(3000), ctx);

// Simulated transport only. Listing is deliberately not proof of permission.
function simulatedSite() {
  const schema = (...required) => ({
    $schema: "http://json-schema.org/draft-07/schema#", type: "object", required, additionalProperties: false,
    properties: Object.fromEntries(required.map(key => [key, { type: "string", minLength: 1 }])),
  });
  const fields = ["id", "revision", "title"];
  const input = schema(...fields);
  input.properties.title.maxLength = 120;
  const tool = (name, inputSchema, outputSchema) => ({
    name, inputSchema, outputSchema, description: "PRIVATE_DESCRIPTION", annotations: { destructiveHint: false },
  });
  return {
    current: { ...selected }, role: "editor", grants: new Set([read, propose]), version: "1.0.0",
    effects: { [read]: "read", [propose]: "proposal" },
    tools: [tool(read, schema("id"), schema(...fields)), tool(propose, input, schema(...fields, "previousTitle")),
      tool("studio-notes__publish", input, schema(...fields))],
    calls: [],
    async inspect(scope) {
      if (this.role !== "editor" || Object.keys(selected).some(k => this.current[k] !== scope[k])) return false;
      const effects = Object.fromEntries([...this.grants].map(name => [name, this.effects[name]]));
      return { version: this.version, tools: this.tools, effects };
    },
    async call(scope, args) {
      this.beforeDispatch?.();
      if (!permits(scope, await this.inspect(scope))) return { isError: true, content: [{ type: "text", text: "PRIVATE_ERROR" }] };
      this.calls.push({ scope, name: scope.action, arguments: args });
      const data = scope.action === read ? { ...note } : { ...args, previousTitle: note.title };
      this.afterDispatch?.(data);
      return { structuredContent: data, content: [{ type: "text", text: "PRIVATE_CONTEXT" }] };
    },
  };
}

// Real pi-durable, real SQLite file. Reopening replaces the registry, provider and harness.
function session(t, site = simulatedSite()) {
  const dir = mkdtempSync(join(tmpdir(), "pi-note-tools-"));
  const dbPath = join(dir, "session.sqlite");
  const recoveryPath = join(dir, "interrupted.sqlite");
  const requests = [];
  const reports = [];
  let harness;
  t.after(async () => {
    await harness?.close(ctx);
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(reports, []);
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_|local-site|local-editor|First light/);
  });
  async function open(steps, selection = selected, path = dbPath) {
    await harness?.close(ctx);
    const adapter = await createNoteTools(site, selection);
    const registry = createRegistry();
    registry.install(adapter.extension);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(steps.map(step => request => {
      requests.push(structuredClone(request));
      return step();
    }));
    const model = faux.getModel();
    harness = await Harness.open(await openNodeSqliteStorage(path), {
      models, registry, onReport: report => reports.push(report),
      settings: {
        extensions: [adapter.extension], retry: { enabled: false, maxRetries: 0 },
        compaction: { enabled: false }, toolExecution: "sequential",
      },
    }, ctx);
    const conversation = await harness.root(ctx, {
      agent: { model: { provider: model.provider, modelId: model.id }, maxTurns: 4 }, init: adapter.init,
    });
    const current = harness;
    return {
      conversation,
      resume: () => adapter.resume(current, conversation.id),
      selectedNote: () => adapter.selectedNote(current, conversation.id),
      result: () => adapter.result(current, conversation.id),
      wait: async id => (await current.submission(id, ctx)).wait(deadline()),
    };
  }
  async function park() {
    const { conversation } = await open([check, suggest]);
    const watch = await harness.watchTaskGraph(ctx);
    const parked = Promise.withResolvers();
    watch.start(event => {
      if (event.kind === "value" && Object.values(event.value.tasks).some(task =>
        task.kind === "pi.tool" && task.state.status === "sleeping")) parked.resolve();
    });
    try {
      const submission = await conversation.submit(input, ctx);
      await Promise.race([parked.promise, submission.wait(deadline()).then(() => assert.fail("expected a parked tool"))]);
      assert.deepEqual(site.calls.map(c => c.name), [read]);
      return submission.id;
    } finally {
      await watch.stop();
    }
  }
  // Capture the committed SQLite state while the transport has the call but Pi has no reply.
  function snapshotInFlight() {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("VACUUM INTO ?").run(recoveryPath);
    } finally {
      db.close();
    }
  }
  return { site, open, park, requests, snapshotInFlight, recover: () => open([finish], selected, recoveryPath) };
}

test("real Durable restart: reauthorize a parked proposal, never replay or apply it (simulated site)", async t => {
  const { site, park, open, requests } = session(t);
  const id = await park();
  const next = await open([finish]);
  assert.equal(await next.result(), undefined);
  assert.equal(await next.resume(), true);
  assert.equal((await next.wait(id)).status, "done");
  assert.deepEqual(await next.result(), proposal);
  const again = await open([]);
  assert.equal(await again.resume(), false);
  assert.equal((await again.conversation.submit(input, ctx)).id, id);
  assert.deepEqual(await again.result(), proposal);
  assert.deepEqual(await again.selectedNote(), note);
  site.role = "viewer";
  assert.equal(await again.result(), undefined);
  assert.deepEqual(site.calls, [
    { scope: { ...selected, action: read }, name: read, arguments: { id: note.id } },
    { scope: { ...selected, action: propose }, name: propose, arguments: change },
  ]);
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[1]), /Selection checked/);
  assert.match(JSON.stringify(requests[2]), /Proposed only/);
  assert.doesNotMatch(JSON.stringify(requests), /publish/);
});

async function assertRejected({ conversation, result }) {
  const history = await conversation.entries({}, 20, undefined, ctx);
  const last = history.items.find(entry => entry.kind === "pi.tool-result");
  assert.equal(last?.model[0].isError, true);
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE_|First light/);
  assert.equal(await result(), undefined);
  return last;
}

const readDrift = {
  "unknown version": site => { site.version = "1.0.1"; },
  "read input schema": site => { site.tools[0].inputSchema.additionalProperties = true; },
  "read output schema": site => { delete site.tools[0].outputSchema; },
};
const proposalDrift = {
  "proposal input schema": site => { site.tools[1].inputSchema.properties.title.maxLength++; },
  "proposal output schema": site => { site.tools[1].outputSchema.required.pop(); },
};
const readDenied = {
  ...readDrift,
  actor: site => { site.current.actor = "other"; },
  site: site => { site.current.site = "other"; },
  role: site => { site.role = "viewer"; },
  "read grant": site => site.grants.delete(read),
  "stale revision": site => { site.current.revision = "r2"; },
  "stale selection": site => { site.current.id = "note-2"; },
};
for (const [reason, revoke] of Object.entries({
  ...readDenied, ...proposalDrift,
  grant: site => site.grants.delete(propose),
  disabled: site => site.tools.splice(1, 1),
  "unknown effect": site => { site.effects[propose] = "publish"; },
  "wrong effect": site => { site.effects[propose] = "read"; },
  destructive: site => { site.tools[1].annotations.destructiveHint = true; },
  ambiguous: site => site.tools.push(site.tools[1]),
})) {
  test(`resume rechecks ${reason} after reopening, before dispatch`, async t => {
    const { site, open, park, requests } = session(t);
    await park();
    const next = await open([]);
    revoke(site);
    assert.equal(await next.resume(), false);
    assert.equal(await next.result(), undefined);
    assert.equal(requests.length, 2);
    assert.deepEqual(site.calls.map(c => c.name), [read]);
  });
  test(`private result rechecks ${reason}`, async t => {
    const { site, park, open } = session(t);
    const id = await park();
    const next = await open([finish]);
    assert.equal(await next.resume(), true);
    await next.wait(id);
    assert.deepEqual(await next.result(), proposal);
    revoke(site);
    assert.equal(await next.result(), undefined);
    assert.deepEqual(await next.selectedNote(), reason in readDenied ? undefined : note);
  });
}

for (const [reason, mutate] of Object.entries({
  ...readDrift, ...proposalDrift,
  "changed effect": site => { site.effects[propose] = "publish"; },
})) {
  test(`site rejects ${reason} at dispatch after wake`, async t => {
    const { site, park, open } = session(t);
    const id = await park();
    const next = await open([finish]);
    site.beforeDispatch = () => mutate(site);
    assert.equal(await next.resume(), true);
    await next.wait(id);
    await assertRejected(next);
    assert.deepEqual(site.calls.map(c => c.name), [read]);
  });
}

test("the woken tool checks again even after the resume preflight passes", async t => {
  const { site, park, open } = session(t);
  const id = await park();
  const next = await open([finish]);
  const inspect = site.inspect.bind(site);
  site.inspect = async scope => {
    const allowed = await inspect(scope);
    if (scope.action === propose) site.grants.clear();
    return allowed;
  };
  assert.equal(await next.resume(), true);
  await next.wait(id);
  await assertRejected(next);
  assert.deepEqual(site.calls.map(c => c.name), [read]);
});

test("a fresh valid site identity or selection cannot inherit a different parked run", async t => {
  const { site, park, open } = session(t);
  await park();
  for (const key of Object.keys(selected)) {
    site.current = { ...selected, [key]: "other" };
    const next = await open([], site.current);
    assert.equal(await next.resume(), false, key);
  }
  assert.deepEqual(site.calls.map(c => c.name), [read]);
});

test("read-only discovery excludes ungranted tools and reopening cannot widen the run", async t => {
  const { site, open, requests } = session(t);
  site.grants.delete(propose);
  const first = await open([check, finish]);
  await (await first.conversation.submit(input, ctx)).wait(deadline());
  assert.match(JSON.stringify(requests), /studio-notes__read_note/);
  assert.doesNotMatch(JSON.stringify(requests), /propose_title|publish/);
  site.grants.add(propose);
  const next = await open([suggest, finish]);
  await (await next.conversation.submit({ ...input, requestId: "two" }, ctx)).wait(deadline());
  await assertRejected(next);
  assert.deepEqual(site.calls.map(c => c.name), [read]);
});

for (const [reason, step] of Object.entries({
  "additional endpoint": () => call(read, { id: note.id, endpoint: "https://other.invalid" }),
  "target substitution": () => call(read, { id: "note-2" }),
  "unregistered action": () => call("studio-notes__publish", { id: note.id }),
  "proposal before read": suggest,
  "rebound actor": () => call(read, { id: note.id, actor: "other" }),
})) {
  test(`rejects ${reason} without a transport call`, async t => {
    const { site, open } = session(t);
    const run = await open([step, finish]);
    await (await run.conversation.submit(input, ctx)).wait(deadline());
    await assertRejected(run);
    assert.deepEqual(site.calls, []);
  });
}

for (const [reason, patch] of Object.entries({
  "stale proposal": { revision: "r2" },
  "coercible title": { title: 42 },
  "control character": { title: "bad\ntitle" },
  "oversize title": { title: "x".repeat(121) },
  "model confirmation": { confirm: true },
})) {
  test(`rejects ${reason} after a successful read`, async t => {
    const { site, open } = session(t);
    const run = await open([check, () => call(propose, { ...change, ...patch }), finish]);
    await (await run.conversation.submit(input, ctx)).wait(deadline());
    await assertRejected(run);
    assert.deepEqual(site.calls.map(c => c.name), [read]);
  });
}

test("recovery from an in-flight SQLite snapshot reports interruption instead of redispatching", async t => {
  const { site, park, open, snapshotInFlight, recover } = session(t);
  const id = await park();
  const next = await open([finish]);
  site.afterDispatch = snapshotInFlight;
  assert.equal(await next.resume(), true);
  assert.equal((await next.wait(id)).status, "done");
  const recovered = await recover();
  await recovered.wait(id);
  const rejected = await assertRejected(recovered);
  assert.match(JSON.stringify(rejected.data), /interrupted/);
  assert.equal(await recovered.resume(), false);
  assert.deepEqual(site.calls.map(c => c.name), [read, propose]);
});

for (const [reason, alter, expected] of [
  ["revoked before tool", site => { site.role = "viewer"; }, 0],
  ["disabled before tool", site => { site.tools = []; }, 0],
  ["unknown effect", site => { site.effects[read] = "execute"; }, 0],
  ["site veto at dispatch", site => { site.beforeDispatch = () => site.grants.clear(); }, 0],
  ["revoked during read", site => { site.afterDispatch = () => site.grants.clear(); }, 1],
  ["wrong result id", site => { site.afterDispatch = data => { data.id = "note-2"; }; }, 1],
  ["wrong revision", site => { site.afterDispatch = data => { data.revision = "r2"; }; }, 1],
  ["unselected output", site => { site.afterDispatch = data => { data.body = "PRIVATE_BODY"; }; }, 1],
  ["invalid title", site => { site.afterDispatch = data => { data.title = []; }; }, 1],
]) {
  test(`invocation fails closed: ${reason}`, async t => {
    const { site, open } = session(t);
    const run = await open([check, finish]);
    alter(site);
    await (await run.conversation.submit(input, ctx)).wait(deadline());
    await assertRejected(run);
    assert.equal(site.calls.length, expected);
  });
}

for (const [reason, changeResponse] of Object.entries({
  "missing previous title": data => { delete data.previousTitle; },
  "wrong previous title": data => { data.previousTitle = "Another note"; },
  "invented reversibility": data => { data.reversible = true; },
  substituted: data => { data.title = "Not requested"; },
  "lost response": () => { throw new Error("PRIVATE_FAILURE"); },
})) {
  test(`no proposal or blind retry after ${reason}`, async t => {
    const { site, open, park } = session(t);
    const id = await park();
    const next = await open([finish]);
    site.afterDispatch = changeResponse;
    assert.equal(await next.resume(), true);
    await next.wait(id);
    await assertRejected(next);
    const again = await open([suggest, finish]);
    assert.equal(await again.resume(), false);
    await (await again.conversation.submit({ ...input, requestId: "repeat" }, ctx)).wait(deadline());
    await assertRejected(again);
    assert.deepEqual(site.calls.map(c => c.name), [read, propose]);
  });
}
