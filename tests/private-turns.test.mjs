import { createHost } from "./host.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";

const admin = plugin.routes.admin.handler;

const BINDING = "private-turns-binding";
const SITE_URL = "https://site.example.test";
const testSubscription = {
  scope: "personal",
  id: "current",
  providerId: "anthropic",
  label: "Anthropic",
  authType: "api_key",
};

const scopeFor = (siteId, binding = BINDING) =>
  `${encodeURIComponent(siteId)}:${encodeURIComponent(binding)}`;
const turnKey = (actor, binding = BINDING, siteId = SITE_URL) =>
  `active_turn:${encodeURIComponent(scopeFor(siteId, binding))}:${encodeURIComponent(actor)}`;
const copyKey = (actor, binding = BINDING, siteId = SITE_URL) =>
  `reply_copy:${encodeURIComponent(scopeFor(siteId, binding))}:${encodeURIComponent(actor)}`;

function multiEditorHost({
  actors = ["editor-a", "editor-b"],
  role = 40,
  site = { url: SITE_URL, name: "Example Site", locale: "en" },
  workerBinding = BINDING,
  credentialBinding,
  initialKv = {},
  initialProposals = [],
  httpFetch,
} = {}) {
  const host = createHost({
    role,
    initialProposals,
    initialKv,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "anthropic/claude-opus-4.6:high",
      workerToken: "example",
      workerBinding,
      ...(credentialBinding ? { credentialBinding } : {}),
      authorityMode: "read_only",
      enabledCollections: ["pages"],
      choices: actors.map(actor => ({
        actor,
        provider: { ...testSubscription, id: `grant-${actor}` },
        model: "anthropic/claude-opus-4.6:high",
      })),
    },
    httpFetch,
  });
  host.ctx.site = site;
  const asUser = (actor, input, userRole = role) => ({
    ...host.route(input),
    user: actor === undefined ? { role: userRole } : { id: actor, email: `${String(actor)}@example.test`, name: String(actor), role: userRole, createdAt: "" },
  });
  const callAs = (actor, input, userRole = role) => admin(asUser(actor, input, userRole), host.ctx);
  return { ...host, asUser, callAs };
}

function answerFor(body, reply, status = "completed") {
  return Response.json({
    ok: true,
    scope: body.scope ?? "personal",
    binding: body.binding,
    id: body.id,
    model: body.model,
    status,
    reply,
  });
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("timed out waiting for condition");
}

function promptAction(page) {
  const tab = page.blocks.find(b => b.type === "tab");
  return tab.panels[0].blocks[0].columns[0].find(b => b.block_id === "pi-prompt-form").submit.action_id;
}

function rightColumn(page) {
  const tab = page.blocks.find(b => b.type === "tab");
  return tab.panels[0].blocks.find(b => b.type === "columns").columns[1];
}

function taskButtons(page) {
  return rightColumn(page).flatMap(b => b.elements ?? []);
}

function steerForm(page) {
  return rightColumn(page).find(b => b.block_id === "pi-steer-form");
}

function recordTurnKvOps(ctx) {
  const ops = [];
  for (const method of ["get", "getVersioned", "set", "delete", "compareAndSet", "compareAndDelete"]) {
    const original = ctx.kv[method].bind(ctx.kv);
    ctx.kv[method] = async (key, ...rest) => {
      if (typeof key === "string" && (key.startsWith("active_turn") || key.startsWith("reply_copy"))) {
        ops.push({ method, key });
      }
      return original(key, ...rest);
    };
  }
  return ops;
}

test("concurrent sends, isolated busy/reply state, steering, and immediate follow-ups", async () => {
  const pending = new Map();
  let calls = 0;
  const host = multiEditorHost({
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls += 1;
      const key = `${body.actor}:${body.prompt}`;
      const gate = Promise.withResolvers();
      pending.set(key, { gate, body });
      return gate.promise;
    },
  });

  const formA = promptAction(await host.callAs("editor-a", { type: "page_load" }));
  const formB = promptAction(await host.callAs("editor-b", { type: "page_load" }));
  const sendA = host.callAs("editor-a", { type: "form_submit", action_id: formA, values: { prompt: "Alpha prompt" } });
  const sendB = host.callAs("editor-b", { type: "form_submit", action_id: formB, values: { prompt: "Beta prompt" } });
  await waitUntil(() => pending.size === 2);

  // Each editor sees only their own busy task and can steer it without affecting the other.
  const busyA = await host.callAs("editor-a", { type: "page_load" });
  const busyB = await host.callAs("editor-b", { type: "page_load" });
  assert.match(JSON.stringify(busyA), /Alpha prompt/);
  assert.doesNotMatch(JSON.stringify(busyA), /Beta prompt/);
  assert.match(JSON.stringify(busyB), /Beta prompt/);
  assert.doesNotMatch(JSON.stringify(busyB), /Alpha prompt/);

  const steerA = await host.callAs("editor-a", {
    type: "form_submit",
    action_id: steerForm(busyA).submit.action_id,
    values: { steerMessage: "Alpha note" },
  });
  assert.equal(steerA.toast?.type, "info");
  assert.equal((await host.ctx.kv.get(turnKey("editor-b"))).note, undefined);

  // Resolve B while A is still running.
  const entryB = pending.get("editor-b:Beta prompt");
  entryB.gate.resolve(answerFor(entryB.body, "Beta answer"));
  const resB = await sendB;
  assert.equal(resB.toast?.type, "success");
  assert.match(JSON.stringify(resB), /Beta answer/);
  assert.doesNotMatch(JSON.stringify(resB), /Alpha prompt|Alpha note/);
  assert.equal((await host.ctx.kv.get(turnKey("editor-a"))).status, "running");

  // Resolve A.
  const entryA = pending.get("editor-a:Alpha prompt");
  entryA.gate.resolve(answerFor(entryA.body, "Alpha answer"));
  const resA = await sendA;
  assert.equal(resA.toast?.type, "success");
  assert.match(JSON.stringify(resA), /Alpha answer/);
  assert.match(JSON.stringify(resA), /Alpha note/);
  assert.doesNotMatch(JSON.stringify(resA), /Beta prompt|Beta answer/);

  // Both editors can immediately send follow-ups without clearing each other.
  const followA = host.callAs("editor-a", { type: "form_submit", action_id: promptAction(resA), values: { prompt: "Alpha follow-up" } });
  const followB = host.callAs("editor-b", { type: "form_submit", action_id: promptAction(resB), values: { prompt: "Beta follow-up" } });
  await waitUntil(() => pending.has("editor-a:Alpha follow-up") && pending.has("editor-b:Beta follow-up"));
  const fA = pending.get("editor-a:Alpha follow-up");
  const fB = pending.get("editor-b:Beta follow-up");
  fA.gate.resolve(answerFor(fA.body, "Alpha follow-up reply"));
  fB.gate.resolve(answerFor(fB.body, "Beta follow-up reply"));
  const [doneA, doneB] = await Promise.all([followA, followB]);
  assert.match(JSON.stringify(doneA), /Alpha follow-up reply/);
  assert.doesNotMatch(JSON.stringify(doneA), /Beta follow-up/);
  assert.match(JSON.stringify(doneB), /Beta follow-up reply/);
  assert.doesNotMatch(JSON.stringify(doneB), /Alpha follow-up/);
  assert.equal(calls, 4);
  assert.equal(await host.ctx.kv.get("active_turn"), null);
  assert.equal(await host.ctx.kv.get("reply_copy:editor-a"), null);
  assert.equal(await host.ctx.kv.get("reply_copy:editor-b"), null);
});

test("cross-editor probes of steer, clear, reply_part, copy_part, and discard_copy fail closed with zero leaked text", async () => {
  const longText = "ALPHA_PRIVATE_PAYLOAD_" + "A".repeat(70_000) + "_ALPHA_END";
  const host = multiEditorHost({
    httpFetch: async (_url, init) => answerFor(JSON.parse(init.body), longText),
  });

  // editor-a creates a long reply (populates both scoped active_turn and scoped reply_copy).
  const formA = promptAction(await host.callAs("editor-a", { type: "page_load" }));
  const replyA = await host.callAs("editor-a", {
    type: "form_submit",
    action_id: formA,
    values: { prompt: "Alpha confidential prompt" },
  });
  assert.equal(replyA.toast?.type, "success");
  const aTurn = await host.ctx.kv.get(turnKey("editor-a"));
  const aCopy = await host.ctx.kv.get(copyKey("editor-a"));
  assert.ok(aTurn?.turnId && aCopy?.turnId === aTurn.turnId);

  // editor-b tries every cross-editor action with editor-a's turnId.
  const probes = [
    { type: "form_submit", action_id: `steer_agent_${aTurn.turnId}`, values: { steerMessage: "Injected" } },
    { type: "block_action", action_id: "check_status", value: aTurn.turnId },
    { type: "block_action", action_id: "reply_part_0", value: aTurn.turnId },
    { type: "block_action", action_id: "reply_part_16384", value: aTurn.turnId },
    { type: "block_action", action_id: "copy_part_0", value: aTurn.turnId },
    { type: "block_action", action_id: "discard_copy", value: aTurn.turnId },
  ];
  for (const probe of probes) {
    const res = await host.callAs("editor-b", probe);
    assert.equal(validateBlockResponse(res).valid, true);
    assert.equal(res.toast?.type, "error", probe.action_id);
    assert.doesNotMatch(JSON.stringify(res), /ALPHA_PRIVATE_PAYLOAD|Alpha confidential prompt|ALPHA_END/);
  }

  // editor-a's turn and overflow copy remain completely intact.
  assert.deepEqual(await host.ctx.kv.get(turnKey("editor-a")), aTurn);
  assert.deepEqual(await host.ctx.kv.get(copyKey("editor-a")), aCopy);

  // Also ensure editor-b's page_load never shows Open saved reply for editor-a.
  const bPage = await host.callAs("editor-b", { type: "page_load" });
  assert.doesNotMatch(JSON.stringify(bPage), /Open saved reply|ALPHA_PRIVATE_PAYLOAD|Alpha confidential prompt/);
  assert.ok(taskButtons(replyA).some(b => b.action_id === "check_status"));
});

test("same-editor and cross-editor late-answer guards preserve newer and peer turns", async () => {
  const pending = [];
  const host = multiEditorHost({
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const gate = Promise.withResolvers();
      pending.push({ body, gate });
      return gate.promise;
    },
  });

  // editor-a sends turn 1 (slow).
  const formA1 = promptAction(await host.callAs("editor-a", { type: "page_load" }));
  const sendA1 = host.callAs("editor-a", { type: "form_submit", action_id: formA1, values: { prompt: "A1" } });
  await waitUntil(() => pending.length === 1);

  // editor-b sends and completes turn B1.
  const formB1 = promptAction(await host.callAs("editor-b", { type: "page_load" }));
  const sendB1 = host.callAs("editor-b", { type: "form_submit", action_id: formB1, values: { prompt: "B1" } });
  await waitUntil(() => pending.length === 2);
  pending[1].gate.resolve(answerFor(pending[1].body, "B1 reply"));
  assert.equal((await sendB1).toast?.type, "success");

  // editor-a sends turn 2 (fast) replacing A1 in editor-a's own slot.
  const formA2 = promptAction(await host.callAs("editor-a", { type: "page_load" }));
  const sendA2 = host.callAs("editor-a", { type: "form_submit", action_id: formA2, values: { prompt: "A2" } });
  await waitUntil(() => pending.length === 3);
  pending[2].gate.resolve(answerFor(pending[2].body, "A2 reply"));
  assert.equal((await sendA2).toast?.type, "success");

  // Now A1 finishes late: it cannot overwrite A2 OR touch B1.
  pending[0].gate.resolve(answerFor(pending[0].body, "A1 stale reply"));
  const staleA1 = await sendA1;
  assert.match(staleA1.toast?.message ?? "", /task changed/i);
  assert.match(JSON.stringify(staleA1.blocks), /A1 stale reply/);
  assert.equal((await host.ctx.kv.get(turnKey("editor-a"))).lastUpdate, "A2 reply");
  assert.equal((await host.ctx.kv.get(turnKey("editor-b"))).lastUpdate, "B1 reply");
});

test("missing, empty, untrimmed, and oversized editor IDs withhold private turns with zero KV turn ops", async () => {
  const host = multiEditorHost({
    httpFetch: async () => assert.fail("invalid actor must never dispatch"),
  });
  const ops = recordTurnKvOps(host.ctx);

  for (const badActor of [undefined, "", "   ", " editor-a", "editor-a ", "x".repeat(129)]) {
    ops.length = 0;
    const loaded = await host.callAs(badActor, { type: "page_load" });
    assert.equal(validateBlockResponse(loaded).valid, true);
    assert.deepEqual(ops, [], `page_load touched turn KV for ${JSON.stringify(badActor)}`);

    for (const action of [
      { type: "form_submit", action_id: "ask_agent", values: { prompt: "Should fail" } },
      { type: "form_submit", action_id: "steer_agent_turn_1", values: { steerMessage: "Note" } },
      { type: "block_action", action_id: "check_status", value: "turn_1" },
      { type: "block_action", action_id: "reply_part_0", value: "turn_1" },
      { type: "block_action", action_id: "copy_part_0", value: "turn_1" },
      { type: "block_action", action_id: "discard_copy", value: "turn_1" },
    ]) {
      const res = await host.callAs(badActor, action);
      assert.equal(res.toast?.type, "error", `${action.action_id} for ${JSON.stringify(badActor)}`);
      assert.deepEqual(ops, [], `${action.action_id} touched turn KV for ${JSON.stringify(badActor)}`);
    }
  }
});

test("site ID and Worker binding isolate turns, token rotation preserves them, and delimiters cannot collide", async () => {
  const hostAB = multiEditorHost({
    site: { id: "a:b", url: "https://one.example.test", name: "One", locale: "en" },
    workerBinding: "c",
    httpFetch: async (_url, init) => answerFor(JSON.parse(init.body), "site-ab-bind-c"),
  });
  const form1 = promptAction(await hostAB.callAs("editor-a", { type: "page_load" }));
  await hostAB.callAs("editor-a", { type: "form_submit", action_id: form1, values: { prompt: "Prompt AB/C" } });

  // Same KV backing store, different delimiter split: site.id="a", workerBinding="b:c".
  const sharedKv = hostAB.ctx.kv;
  const hostABC = multiEditorHost({
    site: { id: "a", url: "https://one.example.test", name: "One", locale: "en" },
    workerBinding: "b:c",
    httpFetch: async (_url, init) => answerFor(JSON.parse(init.body), "site-a-bind-bc"),
  });
  hostABC.ctx.kv = sharedKv;
  const pageABC = await hostABC.callAs("editor-a", { type: "page_load" });
  assert.doesNotMatch(JSON.stringify(pageABC), /site-ab-bind-c|Prompt AB\/C/);

  const form2 = promptAction(pageABC);
  await hostABC.callAs("editor-a", { type: "form_submit", action_id: form2, values: { prompt: "Prompt A/BC" } });
  const key1 = turnKey("editor-a", "c", "a:b");
  const key2 = turnKey("editor-a", "b:c", "a");
  assert.notEqual(key1, key2);
  assert.equal((await sharedKv.get(key1)).lastUpdate, "site-ab-bind-c");
  assert.equal((await sharedKv.get(key2)).lastUpdate, "site-a-bind-bc");

  // Token rotation keeps credentialBinding="c" while changing workerBinding="c-rotated" -> same private turn stays visible.
  const rotated = multiEditorHost({
    site: { id: "a:b", url: "https://one.example.test", name: "One", locale: "en" },
    workerBinding: "c-rotated",
    credentialBinding: "c",
  });
  rotated.ctx.kv = sharedKv;
  const afterRotate = await rotated.callAs("editor-a", { type: "page_load" });
  assert.match(JSON.stringify(afterRotate), /site-ab-bind-c/);
  assert.doesNotMatch(JSON.stringify(afterRotate), /site-a-bind-bc/);
});

test("truncated, interrupted, and unconfirmed turns stay isolated per editor with zero auto-resend on reload", async () => {
  let fetches = 0;
  const host = multiEditorHost({
    actors: ["editor-a", "editor-b", "editor-c"],
    httpFetch: async (_url, init) => {
      fetches += 1;
      const body = JSON.parse(init.body);
      if (body.actor === "editor-a") return answerFor(body, "A partial", "truncated");
      if (body.actor === "editor-b") return answerFor(body, "B fragment", "interrupted");
      throw new Error("network dropped");
    },
  });

  for (const actor of ["editor-a", "editor-b", "editor-c"]) {
    const form = promptAction(await host.callAs(actor, { type: "page_load" }));
    await host.callAs(actor, { type: "form_submit", action_id: form, values: { prompt: `Prompt ${actor}` } });
  }
  assert.equal(fetches, 3);

  const [reloadA, reloadB, reloadC] = await Promise.all([
    host.callAs("editor-a", { type: "page_load" }),
    host.callAs("editor-b", { type: "page_load" }),
    host.callAs("editor-c", { type: "page_load" }),
  ]);
  assert.equal(fetches, 3, "reloads must never resend");

  assert.match(JSON.stringify(reloadA), /Response truncated.*A partial|A partial.*Response truncated/);
  assert.doesNotMatch(JSON.stringify(reloadA), /B fragment|Outcome unconfirmed/);

  assert.match(JSON.stringify(reloadB), /Response interrupted.*B fragment|B fragment.*Response interrupted/);
  assert.doesNotMatch(JSON.stringify(reloadB), /A partial|Outcome unconfirmed/);

  assert.match(JSON.stringify(reloadC), /Outcome unconfirmed/);
  assert.match(JSON.stringify(reloadC), /confirm whether this finished/i);
  assert.doesNotMatch(JSON.stringify(reloadC), /A partial|B fragment/);
});

test("role downgrade below Editor blocks access with zero private turn reads", async () => {
  const host = multiEditorHost({
    httpFetch: async (_url, init) => answerFor(JSON.parse(init.body), "Private answer"),
  });
  const form = promptAction(await host.callAs("editor-a", { type: "page_load" }));
  await host.callAs("editor-a", { type: "form_submit", action_id: form, values: { prompt: "Private prompt" } });

  const ops = recordTurnKvOps(host.ctx);
  const downgraded = await host.callAs("editor-a", { type: "page_load" }, 30);
  assert.match(JSON.stringify(downgraded), /Permission denied/);
  assert.doesNotMatch(JSON.stringify(downgraded), /Private answer|Private prompt/);
  assert.deepEqual(ops, []);
});

test("legacy global active_turn and unscoped reply_copy stay byte-intact and invisible while shared proposals stay separate", async () => {
  const legacyTurn = {
    turnId: "legacy-shared-turn",
    prompt: "LEGACY_SHARED_SENTINEL_PROMPT",
    status: "completed",
    lastUpdate: "LEGACY_SHARED_SENTINEL_REPLY",
  };
  const legacyCopy = {
    turnId: "legacy-copy-turn",
    text: "LEGACY_UNSCOPED_COPY_SENTINEL",
    status: "completed",
  };
  const sharedProposal = {
    proposalId: "prop-shared-1",
    model: "anthropic/claude-opus-4.6:high",
    collection: "pages",
    entryId: "home",
    summary: "Shared approval queue item",
    targetTool: "content:collaborate",
    createdAt: "2026-12-28T00:00:00.000Z",
  };
  const host = multiEditorHost({
    initialKv: {
      active_turn: legacyTurn,
      "reply_copy:editor-a": legacyCopy,
    },
    initialProposals: [sharedProposal],
    httpFetch: async (_url, init) => answerFor(JSON.parse(init.body), "New private reply"),
  });

  const beforeTurn = JSON.stringify(await host.ctx.kv.get("active_turn"));
  const beforeCopy = JSON.stringify(await host.ctx.kv.get("reply_copy:editor-a"));

  const pageA = await host.callAs("editor-a", { type: "page_load" });
  const serializedA = JSON.stringify(pageA);
  assert.doesNotMatch(serializedA, /LEGACY_SHARED_SENTINEL_PROMPT|LEGACY_SHARED_SENTINEL_REPLY|LEGACY_UNSCOPED_COPY_SENTINEL/);
  assert.match(serializedA, /Shared approval queue item/);

  // Send a private prompt, then clear it.
  const sentA = await host.callAs("editor-a", {
    type: "form_submit",
    action_id: promptAction(pageA),
    values: { prompt: "New private prompt" },
  });
  assert.match(JSON.stringify(sentA), /New private reply/);
  assert.doesNotMatch(JSON.stringify(sentA), /LEGACY_SHARED_SENTINEL/);
  const clearBtn = taskButtons(sentA).find(b => b.action_id === "check_status");
  await host.callAs("editor-a", { type: "block_action", action_id: "check_status", value: clearBtn.value });

  // Legacy records remain byte-intact; shared proposal stays visible to editor-b.
  assert.equal(JSON.stringify(await host.ctx.kv.get("active_turn")), beforeTurn);
  assert.equal(JSON.stringify(await host.ctx.kv.get("reply_copy:editor-a")), beforeCopy);
  const pageB = await host.callAs("editor-b", { type: "page_load" });
  assert.match(JSON.stringify(pageB), /Shared approval queue item/);
  assert.doesNotMatch(JSON.stringify(pageB), /New private prompt|New private reply|LEGACY_SHARED_SENTINEL/);
});

test("personal provider copy states ordinary prompts stay with the account and proposals are shared", async () => {
  const host = multiEditorHost({
    actors: [],
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        scope: "personal",
        binding: body.binding,
        revision: "rev-1",
        providers: [{ id: "anthropic", name: "Anthropic", key: true }],
      });
    },
  });
  const providers = await host.callAs("editor-a", { type: "block_action", action_id: "pi_list" });
  const text = JSON.stringify(providers);
  assert.match(text, /Ordinary prompts and replies stay with your EmDash account on this store/);
  assert.match(text, /approval queue/i);
  assert.doesNotMatch(text, /visible in the shared workspace/i);
});
