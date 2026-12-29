import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ConversationsManager } from "../src/conversations.ts";
import { EmDashPiDurableAgent } from "../src/index.ts";
import { PUBLIC_DOCS_ORIGIN } from "../src/docs-lookup.ts";

const BINDING = "sample-worker-binding";
const SITE_A = "site-alpha";
const SITE_B = "site-beta";
const EDITOR_A = "editor-alpha";
const EDITOR_B = "editor-beta";

function createSqliteDoStorage(dbPath) {
  const db = new DatabaseSync(dbPath);
  const storage = {
    sql: {
      exec(query, ...bindings) {
        const stmt = db.prepare(query);
        const trimmed = query.trim().toUpperCase();
        const returnsRows =
          trimmed.startsWith("SELECT") ||
          trimmed.startsWith("PRAGMA") ||
          trimmed.includes("RETURNING");
        const rows = returnsRows ? stmt.all(...bindings) : (stmt.run(...bindings), []);
        let index = 0;
        return {
          next() {
            if (index < rows.length) return { done: false, value: rows[index++] };
            return { done: true, value: undefined };
          },
          toArray() {
            return rows;
          },
        };
      },
    },
    async transaction(closure) {
      db.exec("BEGIN");
      try {
        const result = await closure();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    },
  };
  return {
    db,
    ctx: { storage, waitUntil() {} },
    snapshotTo(targetPath) {
      db.prepare("VACUUM INTO ?").run(targetPath);
    },
    close() {
      db.close();
    },
  };
}

function createDynamicMultiPluginSite({ allowedSite = SITE_A } = {}) {
  const objSchema = (properties, required = []) => ({
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  });

  // External site records (proposals, Designs, schedules) to prove deletion & navigation write ZERO data.
  const externalState = {
    proposals: [{ id: "prop-1", status: "waiting_for_human", title: "Spring Launch" }],
    designs: [{ id: "design-1", revision: "d-r1", name: "Homepage Hero" }],
    inventoryItems: [{ id: "sku-1", revision: "inv-r1", name: "Ceramic Mug", stock: 2 }],
    workspaceProjects: [{ id: "proj-1", revision: "ws-r1", name: "Q2 Campaign" }],
    analyticsSummary: { id: "summary-1", revision: "an-r1", visitors: 420, conversionRate: "3.4%" },
    bakerySchedule: { id: "bake-1", revision: "bk-r1", slot: "06:00", batch: "Sourdough" },
  };

  // Five independent plugins installed dynamically with zero Pi SDK imports or Pi-side special cases:
  // Inventory, Workspace, Canvas, third-party (acme-analytics), and merchant-authored (my-bakery).
  const plugins = new Map([
    [
      "inventory",
      {
        version: "1.0.0",
        tools: [
          {
            name: "inventory__list_items",
            description: "List inventory items and low-stock counts.",
            inputSchema: objSchema({ lowStockOnly: { type: "boolean" } }),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: () => ({ structuredContent: { items: externalState.inventoryItems } }),
          },
          {
            name: "inventory__get_item",
            description: "Get one inventory item by id.",
            inputSchema: objSchema({ id: { type: "string", minLength: 1 } }, ["id"]),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: args => {
              const item = externalState.inventoryItems.find(x => x.id === args.id);
              return item ? { structuredContent: { item } } : { isError: true };
            },
          },
          {
            name: "inventory__adjust_stock",
            description: "Mutate inventory stock quantity directly.",
            inputSchema: objSchema({ id: { type: "string" }, delta: { type: "number" } }, ["id", "delta"]),
            annotations: { readOnlyHint: false, destructiveHint: true },
            run: () => {
              state.mutations += 1;
              return { structuredContent: { mutated: true } };
            },
          },
        ],
      },
    ],
    [
      "workspace",
      {
        version: "1.0.0",
        tools: [
          {
            name: "workspace__list_projects",
            description: "List Workspace editorial projects.",
            inputSchema: objSchema({}),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: () => ({ structuredContent: { projects: externalState.workspaceProjects } }),
          },
          {
            name: "workspace__get_project",
            description: "Read one Workspace project.",
            inputSchema: objSchema({ id: { type: "string", minLength: 1 } }, ["id"]),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: args => {
              const project = externalState.workspaceProjects.find(x => x.id === args.id);
              return project ? { structuredContent: { record: project } } : { isError: true };
            },
          },
          {
            name: "workspace__delete_project",
            description: "Delete a Workspace project.",
            inputSchema: objSchema({ id: { type: "string" } }, ["id"]),
            annotations: { readOnlyHint: false, destructiveHint: true },
            run: () => {
              state.mutations += 1;
              return { structuredContent: { deleted: true } };
            },
          },
        ],
      },
    ],
    [
      "canvas",
      {
        version: "1.0.0",
        tools: [
          {
            name: "canvas__list_designs",
            description: "List saved Canvas designs.",
            inputSchema: objSchema({}),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: () => ({ structuredContent: { designs: externalState.designs } }),
          },
          {
            name: "canvas__get_design",
            description: "Read one Canvas design by id.",
            inputSchema: objSchema({ id: { type: "string", minLength: 1 } }, ["id"]),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: args => {
              const design = externalState.designs.find(x => x.id === args.id);
              return design ? { structuredContent: { record: design } } : { isError: true };
            },
          },
          {
            name: "canvas__publish_design",
            description: "Publish a Canvas design live.",
            inputSchema: objSchema({ id: { type: "string" } }, ["id"]),
            annotations: { readOnlyHint: false, destructiveHint: true },
            run: () => {
              state.mutations += 1;
              return { structuredContent: { published: true } };
            },
          },
        ],
      },
    ],
    [
      "acme-analytics",
      {
        // Independent third-party plugin (no Pi SDK imports)
        version: "2.3.0",
        tools: [
          {
            name: "acme-analytics__get_summary",
            description: "Read store traffic and conversion summary.",
            inputSchema: objSchema({ window: { type: "string" } }),
            annotations: { readOnlyHint: true, destructiveHint: false },
            run: () => ({ structuredContent: { data: externalState.analyticsSummary } }),
          },
          {
            name: "acme-analytics__purge_events",
            description: "Purge historical analytics events.",
            inputSchema: objSchema({}),
            annotations: { readOnlyHint: false, destructiveHint: true },
            run: () => {
              state.mutations += 1;
              return { structuredContent: { purged: true } };
            },
          },
        ],
      },
    ],
    [
      "my-bakery",
      {
        // Independent merchant-authored plugin (no Pi SDK imports, stock EmDash annotations style)
        version: "0.4.0",
        tools: [
          {
            name: "my-bakery__read_oven_schedule",
            description: "Read today's bakery oven schedule.",
            inputSchema: objSchema({}),
            annotations: { destructiveHint: false },
            run: () => ({ structuredContent: { record: externalState.bakerySchedule } }),
          },
          {
            name: "my-bakery__propose_bake_slot",
            description: "Propose a new bakery oven slot without changing the schedule.",
            inputSchema: objSchema(
              { slot: { type: "string", minLength: 1 }, batch: { type: "string", minLength: 1 } },
              ["slot", "batch"],
            ),
            annotations: { destructiveHint: false },
            run: args => ({
              structuredContent: {
                proposalOnly: true,
                previousSlot: externalState.bakerySchedule.slot,
                proposedSlot: args.slot,
                batch: args.batch,
              },
            }),
          },
          {
            name: "my-bakery__update_schedule",
            description: "Overwrite the live oven schedule.",
            inputSchema: objSchema({ slot: { type: "string" } }, ["slot"]),
            annotations: { destructiveHint: false },
            run: () => {
              state.mutations += 1;
              return { structuredContent: { updated: true } };
            },
          },
        ],
      },
    ],
  ]);

  const state = {
    allowedSite,
    revokedActors: new Set(),
    navRevokedActors: new Set(),
    supportedNavPlugins: new Set(["inventory", "workspace", "canvas", "acme-analytics", "my-bakery", "emdash"]),
    listCalls: [],
    toolCalls: [],
    navChecks: [],
    mutations: 0,
    externalState,
    plugins,
  };

  function isIdentityAuthorized(identity) {
    return identity.siteScope === state.allowedSite && !state.revokedActors.has(identity.actorId);
  }

  function currentRevisionFor(plugin, id) {
    if (plugin === "inventory") return externalState.inventoryItems.find(x => x.id === id)?.revision;
    if (plugin === "workspace") return externalState.workspaceProjects.find(x => x.id === id)?.revision;
    if (plugin === "canvas") return externalState.designs.find(x => x.id === id)?.revision;
    if (plugin === "acme-analytics" && id === externalState.analyticsSummary.id) return externalState.analyticsSummary.revision;
    if (plugin === "my-bakery" && id === externalState.bakerySchedule.id) return externalState.bakerySchedule.revision;
    return undefined;
  }

  const adapter = {
    async listTools(identity) {
      state.listCalls.push({ siteScope: identity.siteScope, actorId: identity.actorId });
      if (!isIdentityAuthorized(identity)) {
        throw new Error("SITE_UNAUTHORIZED");
      }
      const tools = [];
      for (const plugin of plugins.values()) {
        for (const tool of plugin.tools) {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations,
          });
        }
      }
      return { tools };
    },

    async callTool(identity, name, args) {
      state.toolCalls.push({ siteScope: identity.siteScope, actorId: identity.actorId, name, args });
      if (!isIdentityAuthorized(identity)) {
        return { isError: true, content: [{ type: "text", text: "DENIED_BY_SITE" }] };
      }
      for (const plugin of plugins.values()) {
        const found = plugin.tools.find(t => t.name === name);
        if (found) return found.run(args);
      }
      return { isError: true, content: [{ type: "text", text: "TOOL_NOT_FOUND" }] };
    },

    async verifyNavigation(identity, hint) {
      state.navChecks.push({ siteScope: identity.siteScope, actorId: identity.actorId, hint });
      if (!isIdentityAuthorized(identity) || state.navRevokedActors.has(identity.actorId)) {
        return { ok: false, reason: "access_denied" };
      }
      if (!state.supportedNavPlugins.has(hint.plugin)) {
        return { ok: false, reason: "unsupported" };
      }
      if (hint.target?.id && hint.target?.revision) {
        const liveRev = currentRevisionFor(hint.plugin, hint.target.id);
        if (liveRev && liveRev !== hint.target.revision) {
          return { ok: false, reason: "revision_changed" };
        }
      }
      return { ok: true };
    },
  };

  return { state, adapter };
}

function createHarnessTestEnv(t, { site, nowFn, docsFetch, onAfterPendingReceipt } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-conv-test-"));
  const dbPath = join(dir, "do.sqlite");
  let clock = 1_700_000_000_000;
  const now = nowFn ?? (() => clock);
  const requests = [];
  let modelSteps = [];
  let grantValid = true;
  let activeStore = createSqliteDoStorage(dbPath);
  let manager;

  function buildModels() {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    faux.setResponses(
      modelSteps.map(step => request => {
        requests.push(structuredClone(request));
        return step(request);
      }),
    );
    return { models, model };
  }

  function openManager(path = dbPath, overrides = {}) {
    if (path !== dbPath) {
      activeStore = createSqliteDoStorage(path);
    }
    manager = new ConversationsManager(
      activeStore.ctx,
      {},
      async () => assert.fail("NativePi should not be called directly when resolveModels is injected"),
      {
        siteMcp: site?.adapter,
        docsFetch,
        now,
        onAfterPendingReceipt: overrides.onAfterPendingReceipt ?? onAfterPendingReceipt,
        resolveModels: async () => {
          if (!grantValid) return { ok: false, reason: "auth" };
          const { models } = buildModels();
          return { ok: true, models };
        },
      },
    );
    return manager;
  }

  openManager();

  t.after(async () => {
    await manager?.close();
    activeStore?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(body) {
    const res = await manager.handle(body);
    return { status: res.status, json: await res.json() };
  }

  function grant() {
    const faux = fauxProvider();
    const model = faux.getModel();
    return {
      binding: BINDING,
      grant: { scope: "personal", id: "grant-1", providerId: model.provider, modelId: model.id },
    };
  }

  async function restart(nextPath = dbPath, overrides = {}) {
    await manager.close();
    activeStore.close();
    activeStore = createSqliteDoStorage(nextPath);
    openManager(nextPath, overrides);
  }

  return {
    dir,
    dbPath,
    call,
    grant,
    restart,
    requests,
    get db() {
      return activeStore.db;
    },
    snapshotTo(path) {
      activeStore.snapshotTo(path);
    },
    setSteps(steps) {
      modelSteps = steps;
    },
    setGrantValid(valid) {
      grantValid = valid;
    },
    advanceClock(ms) {
      clock += ms;
    },
  };
}

test("strict (siteScope, actorId) validation, two-editor isolation, site switch, and deletion leaving external records untouched", async t => {
  const { state, adapter } = createDynamicMultiPluginSite();
  const env = createHarnessTestEnv(t, { site: { adapter } });

  // Seed legacy tables to prove conversations & deletion never touch them.
  env.db.exec(`
    CREATE TABLE turns (turn_id TEXT PRIMARY KEY, prompt TEXT NOT NULL);
    INSERT INTO turns VALUES ('legacy-1', 'keep-me');
  `);

  // Invalid siteScope / actorId fail closed with 400.
  for (const bad of [
    { action: "list" },
    { action: "list", siteScope: "", actorId: EDITOR_A },
    { action: "list", siteScope: " padded ", actorId: EDITOR_A },
    { action: "list", siteScope: "a".repeat(129), actorId: EDITOR_A },
    { action: "list", siteScope: "bad\nscope", actorId: EDITOR_A },
    { action: "list", siteScope: SITE_A, actorId: "" },
    { action: "list", siteScope: SITE_A, actorId: " editor " },
    { action: "list", siteScope: SITE_A, actorId: "b".repeat(129) },
    { action: "list", siteScope: SITE_A, actorId: "bad\u0000actor" },
  ]) {
    const res = await env.call(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(res.json.ok, false);
  }

  // Editor A creates two conversations on SITE_A; Editor B creates one on SITE_A; Editor A creates one on SITE_B.
  const cA1 = await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A, title: "Editor A Private 1" });
  const cA2 = await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A, title: "Editor A Private 2" });
  const cB1 = await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_B, title: "Editor B Private 1" });
  const cSiteB = await env.call({ action: "create", siteScope: SITE_B, actorId: EDITOR_A, title: "Site B Private" });
  assert.equal(cA1.status, 201);
  assert.equal(cA2.status, 201);
  assert.equal(cB1.status, 201);
  assert.equal(cSiteB.status, 201);

  const convA1Id = cA1.json.conversation.id;
  const convA2Id = cA2.json.conversation.id;

  // Send a private turn in Editor A's conversation 1.
  env.setSteps([() => fauxAssistantMessage("PRIVATE_EDITOR_A_REPLY")]);
  const sent = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convA1Id,
    requestId: "req-private-a1",
    prompt: "PRIVATE_EDITOR_A_PROMPT",
    ...env.grant(),
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.message.content, "PRIVATE_EDITOR_A_REPLY");

  // List isolation: Editor A sees only their 2 on SITE_A; Editor B sees only their 1; SITE_B sees only its 1.
  const listA = await env.call({ action: "list", siteScope: SITE_A, actorId: EDITOR_A });
  assert.deepEqual(listA.json.conversations.map(c => c.id).sort(), [convA1Id, convA2Id].sort());
  const listB = await env.call({ action: "list", siteScope: SITE_A, actorId: EDITOR_B });
  assert.deepEqual(listB.json.conversations.map(c => c.id), [cB1.json.conversation.id]);
  const listSiteB = await env.call({ action: "list", siteScope: SITE_B, actorId: EDITOR_A });
  assert.deepEqual(listSiteB.json.conversations.map(c => c.id), [cSiteB.json.conversation.id]);

  // Editor B on same site AND Editor A on another site CANNOT get, send, status, recover, or delete convA1.
  for (const intruder of [
    { siteScope: SITE_A, actorId: EDITOR_B },
    { siteScope: SITE_B, actorId: EDITOR_A },
  ]) {
    assert.equal((await env.call({ action: "get", ...intruder, conversationId: convA1Id })).status, 404);
    assert.equal(
      (
        await env.call({
          action: "send",
          ...intruder,
          conversationId: convA1Id,
          requestId: "req-intruder",
          prompt: "peek",
          ...env.grant(),
        })
      ).status,
      404,
    );
    assert.equal((await env.call({ action: "status", ...intruder, requestId: "req-private-a1" })).status, 404);
    assert.equal((await env.call({ action: "recover", ...intruder, requestId: "req-private-a1" })).status, 404);
    assert.equal((await env.call({ action: "delete", ...intruder, conversationId: convA1Id })).status, 404);
  }

  // Revoked Pi grant fails closed without running model.
  env.setGrantValid(false);
  const revokedSend = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convA1Id,
    requestId: "req-revoked",
    prompt: "Should fail",
    ...env.grant(),
  });
  assert.equal(revokedSend.status, 403);
  assert.equal(revokedSend.json.error, "GRANT_INVALID");
  env.setGrantValid(true);

  // Snapshot external records and call counters before deleting convA1.
  const externalBefore = structuredClone(state.externalState);
  const siteCallsBeforeDelete = state.toolCalls.length + state.listCalls.length + state.navChecks.length;

  const del = await env.call({ action: "delete", siteScope: SITE_A, actorId: EDITOR_A, conversationId: convA1Id });
  assert.equal(del.status, 200);
  assert.equal(del.json.deleted, true);

  // Deleted conversation is gone and ZERO private message text remains in SQLite.
  assert.equal((await env.call({ action: "get", siteScope: SITE_A, actorId: EDITOR_A, conversationId: convA1Id })).status, 404);
  const remainingMessages = env.db.prepare("SELECT content FROM pi_conv_messages WHERE conversation_id = ?").all(convA1Id);
  assert.equal(remainingMessages.length, 0);
  const remainingHarnessEntries = env.db
    .prepare("SELECT record FROM pi_conv_harness_entries")
    .all()
    .map(r => r.record)
    .join("\n");
  assert.doesNotMatch(remainingHarnessEntries, /PRIVATE_EDITOR_A_PROMPT|PRIVATE_EDITOR_A_REPLY/);

  // Other conversations, legacy tables, proposals, Designs, and external records are 100% untouched.
  assert.equal((await env.call({ action: "get", siteScope: SITE_A, actorId: EDITOR_A, conversationId: convA2Id })).status, 200);
  assert.equal((await env.call({ action: "get", siteScope: SITE_A, actorId: EDITOR_B, conversationId: cB1.json.conversation.id })).status, 200);
  assert.deepEqual(
    env.db.prepare("SELECT * FROM turns").all().map(r => ({ ...r })),
    [{ turn_id: "legacy-1", prompt: "keep-me" }],
  );
  assert.deepEqual(state.externalState, externalBefore);
  assert.equal(state.toolCalls.length + state.listCalls.length + state.navChecks.length, siteCallsBeforeDelete);
});

test("non-replaying recovery receipts: duplicate requestId, lost response across restart, interrupted turn -> uncertain, zero text in receipts, TTL expiry", async t => {
  const { adapter } = createDynamicMultiPluginSite();
  const env = createHarnessTestEnv(t, { site: { adapter } });

  const created = await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A, title: "Recovery" });
  const convId = created.json.conversation.id;
  const otherConv = await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A, title: "Other" });
  const otherConvId = otherConv.json.conversation.id;

  // 1. Send a turn that completes; verify receipt table holds ZERO prompt/draft/reply text.
  const secretPrompt = "SECRET_DRAFT_PROMPT_DO_NOT_STORE_IN_RECEIPT";
  const secretReply = "SECRET_ASSISTANT_REPLY_DO_NOT_STORE_IN_RECEIPT";
  env.setSteps([() => fauxAssistantMessage(secretReply)]);
  const first = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-complete-1",
    prompt: secretPrompt,
    receiptTtlMs: 60_000,
    ...env.grant(),
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.reused, false);
  assert.equal(first.json.receipt.state, "completed");
  assert.equal(first.json.message.content, secretReply);
  assert.equal(env.requests.length, 1);

  // Inspect SQLite pi_conv_receipts directly: MUST contain zero prompt, draft, or reply text.
  const receiptRows = env.db.prepare("SELECT * FROM pi_conv_receipts").all();
  assert.equal(receiptRows.length, 1);
  const receiptDump = JSON.stringify(receiptRows);
  assert.doesNotMatch(receiptDump, /SECRET_DRAFT_PROMPT|SECRET_ASSISTANT_REPLY/);

  // Status returns ONLY metadata (no prompt/reply).
  const statusRes = await env.call({
    action: "status",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-complete-1",
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.receipt.state, "completed");
  assert.doesNotMatch(JSON.stringify(statusRes.json), /SECRET_DRAFT_PROMPT|SECRET_ASSISTANT_REPLY/);

  // Duplicate send with same requestId returns existing result with ZERO model replay.
  env.setSteps([]); // Any model call would fail!
  const dup = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-complete-1",
    prompt: secretPrompt,
    ...env.grant(),
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.reused, true);
  assert.equal(dup.json.message.content, secretReply);
  assert.equal(env.requests.length, 1);

  // Duplicate send with same requestId on a different conversationId fails closed (409) without replay.
  const mismatch = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: otherConvId,
    requestId: "req-complete-1",
    prompt: "different conv",
    ...env.grant(),
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error, "CONVERSATION_MISMATCH");
  assert.equal(env.requests.length, 1);

  // 2. Simulate lost response + Durable Object restart: recover returns existing private result with ZERO replay.
  await env.restart();
  env.setSteps([]);
  const recovered = await env.call({
    action: "recover",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-complete-1",
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.json.recovered, true);
  assert.equal(recovered.json.receipt.state, "completed");
  assert.equal(recovered.json.message.content, secretReply);
  assert.equal(env.requests.length, 1);

  // 3. Simulate interrupted in-flight turn BEFORE completion across SQLite restart.
  const crashSnapshotPath = join(env.dir, "crashed-inflight.sqlite");
  await env.restart(env.dbPath, {
    onAfterPendingReceipt: ({ requestId }) => {
      if (requestId === "req-inflight-crash") {
        // Capture committed SQLite while receipt is `pending` and before completion.
        env.snapshotTo(crashSnapshotPath);
      }
    },
  });
  env.setSteps([() => fauxAssistantMessage("Late reply on original instance")]);
  const orig = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-inflight-crash",
    prompt: "Prompt interrupted before recording completion",
    receiptTtlMs: 60_000,
    ...env.grant(),
  });
  assert.equal(orig.status, 200);
  assert.equal(env.requests.length, 2);

  // Reopen fresh Durable Object from the crashed mid-flight SQLite snapshot!
  await env.restart(crashSnapshotPath);
  env.setSteps([]); // Zero model calls permitted!

  const crashedStatus = await env.call({
    action: "status",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-inflight-crash",
  });
  assert.equal(crashedStatus.status, 200);
  assert.equal(crashedStatus.json.receipt.state, "uncertain");
  assert.equal(crashedStatus.json.receipt.errorCode, "INTERRUPTED");

  // Recover and duplicate send BOTH report uncertain honestly without re-executing model or tool calls!
  const crashedRecover = await env.call({
    action: "recover",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-inflight-crash",
  });
  assert.equal(crashedRecover.status, 200);
  assert.equal(crashedRecover.json.receipt.state, "uncertain");
  assert.equal(crashedRecover.json.message, undefined);

  const crashedRetry = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-inflight-crash",
    prompt: "Prompt interrupted before recording completion",
    ...env.grant(),
  });
  assert.equal(crashedRetry.status, 200);
  assert.equal(crashedRetry.json.reused, true);
  assert.equal(crashedRetry.json.receipt.state, "uncertain");
  assert.equal(env.requests.length, 2); // STILL 2 — zero replay!

  // 4. Receipt TTL expiry: advance clock past 60_000ms TTL.
  env.advanceClock(61_000);
  const expiredStatus = await env.call({
    action: "status",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-complete-1",
  });
  assert.equal(expiredStatus.status, 404);
  assert.equal(expiredStatus.json.error, "RECEIPT_EXPIRED");

  const expiredRecover = await env.call({
    action: "recover",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-inflight-crash",
  });
  assert.equal(expiredRecover.status, 404);
  assert.equal(expiredRecover.json.error, "RECEIPT_EXPIRED");

  // Even after receipt TTL expiry, resending the already-completed requestId NEVER replays.
  const postExpiryDup = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-complete-1",
    prompt: secretPrompt,
    ...env.grant(),
  });
  assert.equal(postExpiryDup.status, 409);
  assert.equal(postExpiryDup.json.error, "REQUEST_ALREADY_COMPLETED");
  assert.equal(env.requests.length, 2);
});

test("live MCP discovery, progressive disclosure, docs lookup, per-plugin off/view/suggest, per-tool disable, and 5 dynamic plugins", async t => {
  const { state, adapter } = createDynamicMultiPluginSite();
  const docsRequests = [];
  const docsFetch = async (_url, init) => {
    const req = JSON.parse(init.body);
    docsRequests.push(req);
    if (req.params.name === "search_docs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: {
            results: [
              {
                id: "workspace/getting-started",
                title: "Workspace Getting Started",
                url: `${PUBLIC_DOCS_ORIGIN}/docs/workspace/getting-started`,
                version: "EmDash 1.8.0",
                score: 0.99,
              },
            ],
          },
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: {
          documents: [
            {
              id: "workspace/getting-started",
              title: "Workspace Getting Started",
              url: `${PUBLIC_DOCS_ORIGIN}/docs/workspace/getting-started`,
              version: "EmDash 1.8.0",
              content: "Create a Workspace project from the admin sidebar.",
            },
          ],
        },
      },
    });
  };

  const env = createHarnessTestEnv(t, { site: { adapter }, docsFetch });
  const convId = (await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A })).json.conversation.id;

  // Discover tools: all 5 plugins discovered dynamically, mutations & default-view suggest tools excluded.
  const disc = await env.call({ action: "discover_tools", siteScope: SITE_A, actorId: EDITOR_A });
  assert.equal(disc.status, 200);
  assert.equal(disc.json.grantsExecution, false);
  assert.deepEqual(
    disc.json.plugins.map(p => p.plugin),
    ["acme-analytics", "canvas", "inventory", "my-bakery", "workspace"],
  );
  const allDiscoveredNames = disc.json.plugins.flatMap(p => p.tools.map(x => x.name));
  assert.ok(allDiscoveredNames.includes("inventory__list_items"));
  assert.ok(allDiscoveredNames.includes("workspace__list_projects"));
  assert.ok(allDiscoveredNames.includes("canvas__list_designs"));
  assert.ok(allDiscoveredNames.includes("acme-analytics__get_summary"));
  assert.ok(allDiscoveredNames.includes("my-bakery__read_oven_schedule"));
  // Mutations & suggestion tool blocked under default "view" mode:
  for (const blocked of [
    "inventory__adjust_stock",
    "workspace__delete_project",
    "canvas__publish_design",
    "acme-analytics__purge_events",
    "my-bakery__update_schedule",
    "my-bakery__propose_bake_slot",
  ]) {
    assert.ok(!allDiscoveredNames.includes(blocked), `should not expose ${blocked} under default view`);
  }

  // Progressive disclosure + live read-only tool execution across ALL FIVE plugins + on-demand docs lookup!
  env.setSteps([
    // Turn 1: inspect one tool per plugin via pi_inspect_tool (loads schemas on demand + unlocks tools).
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("pi_inspect_tool", { tool: "inventory__list_items" }),
          fauxToolCall("pi_inspect_tool", { tool: "workspace__list_projects" }),
          fauxToolCall("pi_inspect_tool", { tool: "canvas__list_designs" }),
          fauxToolCall("pi_inspect_tool", { tool: "acme-analytics__get_summary" }),
          fauxToolCall("pi_inspect_tool", { tool: "my-bakery__read_oven_schedule" }),
          fauxToolCall("pi_lookup_docs", { query: "How do I create a Workspace project?" }),
        ],
        { stopReason: "toolUse" },
      ),
    // Turn 2: call all five live read-only tools now unlocked via progressive disclosure.
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("inventory__list_items", { lowStockOnly: true }),
          fauxToolCall("workspace__list_projects", {}),
          fauxToolCall("canvas__list_designs", {}),
          fauxToolCall("acme-analytics__get_summary", { window: "7d" }),
          fauxToolCall("my-bakery__read_oven_schedule", {}),
        ],
        { stopReason: "toolUse" },
      ),
    // Turn 3: final synthesized answer citing the doc.
    () =>
      fauxAssistantMessage(
        "Checked Inventory (Ceramic Mug stock 2), Workspace (Q2 Campaign), Canvas (Homepage Hero), Acme Analytics (420 visitors), and My Bakery (06:00 Sourdough).\n[[docs:1]]",
      ),
  ]);

  const fivePluginTurn = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-five-plugins",
    prompt: "Check all five plugins and Workspace docs for my private store secret-shop.example",
    docsVersions: { emdash: "1.8.0" },
    ...env.grant(),
  });
  assert.equal(fivePluginTurn.status, 200);
  assert.match(fivePluginTurn.json.message.content, /Ceramic Mug/);
  assert.match(fivePluginTurn.json.message.content, /https:\/\/dinkuskit\.com\/docs\/workspace\/getting-started/);
  assert.deepEqual(
    fivePluginTurn.json.message.toolCalls.map(c => `${c.tool}:${c.status}`),
    [
      "inventory__list_items:ok",
      "workspace__list_projects:ok",
      "canvas__list_designs:ok",
      "acme-analytics__get_summary:ok",
      "my-bakery__read_oven_schedule:ok",
    ],
  );
  assert.equal(state.mutations, 0);

  // Verify progressive disclosure on initial model request: ONLY builtin tools offered initially (no raw MCP schemas)!
  const declaredTools = req =>
    (req.messages ?? [])
      .filter(m => m.role === "system")
      .flatMap(m => m.toolsAdded ?? []);
  const firstModelTools = declaredTools(env.requests[0]);
  assert.deepEqual(
    firstModelTools.map(x => x.name).sort(),
    ["pi_inspect_tool", "pi_lookup_docs", "pi_suggest_navigation"],
  );
  assert.doesNotMatch(JSON.stringify(firstModelTools), /lowStockOnly/);
  // Compact capability summaries ARE present in the initial system prompt:
  assert.match(JSON.stringify(env.requests[0]), /inventory__list_items.*acme-analytics__get_summary|acme-analytics__get_summary.*inventory__list_items/);
  // After pi_inspect_tool ran, Turn 2 dynamically unlocked the 5 inspected MCP tools with their schemas!
  const secondModelTools = declaredTools(env.requests[1]);
  assert.deepEqual(
    secondModelTools.map(x => x.name).sort(),
    [
      "acme-analytics__get_summary",
      "canvas__list_designs",
      "inventory__list_items",
      "my-bakery__read_oven_schedule",
      "pi_inspect_tool",
      "pi_lookup_docs",
      "pi_suggest_navigation",
      "workspace__list_projects",
    ],
  );
  assert.match(JSON.stringify(secondModelTools), /lowStockOnly/);
  // Verify on-demand docs lookup sent only canonical vocabulary query, never private prompt text.
  assert.equal(docsRequests[0].params.arguments.query, "workspace");
  assert.doesNotMatch(JSON.stringify(docsRequests), /secret-shop\.example/);

  // Configure per-plugin policy:
  // - acme-analytics: "off"
  // - my-bakery: "suggest" (allows propose_bake_slot, STILL blocks update_schedule mutation!)
  // - disabledTools: ["inventory__get_item"]
  const setPol = await env.call({
    action: "set_policy",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    plugins: { "acme-analytics": "off", "my-bakery": "suggest" },
    disabledTools: ["inventory__get_item"],
  });
  assert.equal(setPol.status, 200);

  // Restart DO to prove policy persists in SQLite across restart!
  await env.restart();
  const gotPol = await env.call({ action: "get_policy", siteScope: SITE_A, actorId: EDITOR_A });
  assert.equal(gotPol.json.policy.plugins["acme-analytics"], "off");
  assert.equal(gotPol.json.policy.plugins["my-bakery"], "suggest");
  assert.deepEqual(gotPol.json.policy.disabledTools, ["inventory__get_item"]);

  // Verify suggest works on my-bakery, while disabled tool, off plugin, and mutation are ALL rejected!
  env.setSteps([
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("pi_inspect_tool", { tool: "my-bakery__propose_bake_slot" }),
          fauxToolCall("pi_inspect_tool", { tool: "my-bakery__update_schedule" }),
          fauxToolCall("pi_inspect_tool", { tool: "acme-analytics__get_summary" }),
          fauxToolCall("pi_inspect_tool", { tool: "inventory__get_item" }),
          fauxToolCall("pi_inspect_tool", { tool: "inventory__list_items" }),
        ],
        { stopReason: "toolUse" },
      ),
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall("my-bakery__propose_bake_slot", { slot: "07:00", batch: "Rye" }),
          fauxToolCall("inventory__list_items", {}),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("Proposed 07:00 Rye slot without modifying schedule."),
  ]);

  const policyTurn = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-policy-checks",
    prompt: "Suggest a new bakery slot and check inventory.",
    ...env.grant(),
  });
  assert.equal(policyTurn.status, 200);
  assert.deepEqual(
    policyTurn.json.message.toolCalls.map(c => `${c.tool}:${c.effect}:${c.status}`),
    ["my-bakery__propose_bake_slot:suggest:ok", "inventory__list_items:read:ok"],
  );
  // Check tool results from turn 1 rejected mutation, off plugin, and disabled tool.
  const secondReqDump = JSON.stringify(env.requests.at(-2));
  assert.match(secondReqDump, /my-bakery__update_schedule.*blocked by policy/);
  assert.match(secondReqDump, /acme-analytics__get_summary.*blocked by policy/);
  assert.match(secondReqDump, /inventory__get_item.*blocked by policy/);
  assert.equal(state.mutations, 0);

  // Non-admin editors without manageStore: true cannot modify policyScope: "site".
  for (const manageStore of [undefined, false, "true"]) {
    const deniedSitePol = await env.call({
      action: "set_policy",
      siteScope: SITE_A,
      actorId: EDITOR_A,
      policyScope: "site",
      ...(manageStore !== undefined ? { manageStore } : {}),
      plugins: { "my-bakery": "off" },
    });
    assert.equal(deniedSitePol.status, 403);
    assert.deepEqual(deniedSitePol.json, { ok: false, error: "FORBIDDEN" });
  }
  // Confirm unauthorized attempts did not alter policy (my-bakery remains "suggest" for EDITOR_A).
  assert.equal((await env.call({ action: "get_policy", siteScope: SITE_A, actorId: EDITOR_A })).json.policy.plugins["my-bakery"], "suggest");

  // Store admin (manageStore: true) site-level policy caps actor-level policy: site sets my-bakery to "view" -> actor cannot widen to "suggest"!
  const allowedSitePol = await env.call({
    action: "set_policy",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    policyScope: "site",
    manageStore: true,
    plugins: { "my-bakery": "view" },
  });
  assert.equal(allowedSitePol.status, 200);
  const cappedPol = await env.call({ action: "get_policy", siteScope: SITE_A, actorId: EDITOR_A });
  assert.equal(cappedPol.json.policy.plugins["my-bakery"], "view");

  // Dynamic removal & upgrade of independent plugins:
  // Remove acme-analytics completely and upgrade my-bakery (mark read_oven_schedule destructive = true -> must fail closed!).
  state.plugins.delete("acme-analytics");
  state.plugins.get("my-bakery").tools[0].annotations = { destructiveHint: true };

  // Inventory, Workspace, and Canvas MUST keep working seamlessly!
  const afterChangeDisc = await env.call({ action: "discover_tools", siteScope: SITE_A, actorId: EDITOR_A });
  assert.deepEqual(
    afterChangeDisc.json.plugins.map(p => p.plugin),
    ["canvas", "inventory", "workspace"],
  );

  // Revocation & cross-site denial at live invocation time:
  // Re-enable my-bakery read tool, start a turn where site revokes actor right before tool call.
  state.plugins.get("my-bakery").tools[0].annotations = { destructiveHint: false };
  env.setSteps([
    () => fauxAssistantMessage(fauxToolCall("pi_inspect_tool", { tool: "workspace__list_projects" }), { stopReason: "toolUse" }),
    () => {
      // Revoke actor on the live site BEFORE tool executes!
      state.revokedActors.add(EDITOR_A);
      return fauxAssistantMessage(fauxToolCall("workspace__list_projects", {}), { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage("Workspace access was denied."),
  ]);
  const revokedToolTurn = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-live-revoke",
    prompt: "Check Workspace projects.",
    ...env.grant(),
  });
  assert.equal(revokedToolTurn.status, 200);
  assert.deepEqual(revokedToolTurn.json.message.toolCalls, [
    { tool: "workspace__list_projects", plugin: "workspace", effect: "read", status: "denied" },
  ]);

  // Cross-site call is denied cleanly.
  state.revokedActors.delete(EDITOR_A);
  const crossSiteDisc = await env.call({ action: "discover_tools", siteScope: SITE_B, actorId: EDITOR_A });
  assert.equal(crossSiteDisc.status, 502);
  assert.equal(crossSiteDisc.json.error, "DISCOVERY_FAILED");
});

test("read-only 'Open this for the merchant' view-navigation hints: verified read-only, zero writes, fallback on unsafe/unsupported/revoked/revision-changed", async t => {
  const { state, adapter } = createDynamicMultiPluginSite();
  const env = createHarnessTestEnv(t, { site: { adapter } });
  const convId = (await env.call({ action: "create", siteScope: SITE_A, actorId: EDITOR_A })).json.conversation.id;

  // Turn off acme-analytics to test plugin_off fallback.
  await env.call({
    action: "set_policy",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    plugins: { "acme-analytics": "off" },
  });

  const externalBefore = structuredClone(state.externalState);

  env.setSteps([
    // First inspect & read inventory item sku-1 (revision inv-r1) so observedRevisions records inv-r1.
    () => fauxAssistantMessage(fauxToolCall("pi_inspect_tool", { tool: "inventory__get_item" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage(fauxToolCall("inventory__get_item", { id: "sku-1" }), { stopReason: "toolUse" }),
    // Suggest 5 navigation hints: 1 valid read-only + 4 invalid/blocked/stale cases.
    () =>
      fauxAssistantMessage(
        [
          // Valid read-only navigation hint
          fauxToolCall("pi_suggest_navigation", {
            label: "Open low-stock Ceramic Mug in Inventory",
            plugin: "inventory",
            path: "/_emdash/admin/inventory/items",
            filter: { status: "low_stock" },
            target: { id: "sku-1", revision: "inv-r1", view: "detail" },
          }),
          // Unsafe mutating path -> invalid_hint fallback
          fauxToolCall("pi_suggest_navigation", {
            label: "Delete Ceramic Mug",
            plugin: "inventory",
            path: "/_emdash/admin/inventory/delete",
          }),
          // Plugin turned off -> plugin_off fallback
          fauxToolCall("pi_suggest_navigation", {
            label: "Open Acme Analytics",
            plugin: "acme-analytics",
            path: "/_emdash/admin/acme-analytics/overview",
          }),
          // Unsupported plugin not installed -> unsupported fallback
          fauxToolCall("pi_suggest_navigation", {
            label: "Open Missing Plugin",
            plugin: "nonexistent-plugin",
            path: "/_emdash/admin/nonexistent-plugin/home",
          }),
          // Stale revision vs observed inv-r1 -> revision_changed fallback
          fauxToolCall("pi_suggest_navigation", {
            label: "Open outdated Ceramic Mug",
            plugin: "inventory",
            path: "/_emdash/admin/inventory/items",
            target: { id: "sku-1", revision: "inv-r0" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("You can open the Ceramic Mug view directly in Inventory."),
  ]);

  const res = await env.call({
    action: "send",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
    requestId: "req-nav-1",
    prompt: "Show me where to inspect Ceramic Mug.",
    ...env.grant(),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.message.navigationHints, [
    {
      label: "Open low-stock Ceramic Mug in Inventory",
      plugin: "inventory",
      path: "/_emdash/admin/inventory/items",
      filter: { status: "low_stock" },
      target: { id: "sku-1", revision: "inv-r1", view: "detail" },
      readOnly: true,
    },
  ]);
  assert.deepEqual(
    res.json.message.navigationFallbacks.map(f => f.reason),
    ["invalid_hint", "plugin_off", "unsupported", "revision_changed"],
  );
  assert.ok(res.json.message.navigationFallbacks.every(f => f.supported === false && f.fallbackText.length > 10));
  assert.equal(state.mutations, 0);
  assert.deepEqual(state.externalState, externalBefore);

  // Now simulate revision changing on the site (`inv-r1` -> `inv-r2`):
  // Re-reading via `get` MUST downgrade the previously valid hint to a `revision_changed` fallback!
  state.externalState.inventoryItems[0].revision = "inv-r2";
  const afterRevChange = await env.call({
    action: "get",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    conversationId: convId,
  });
  const assistantMsg1 = afterRevChange.json.messages.find(m => m.role === "assistant");
  assert.equal(assistantMsg1.navigationHints, undefined);
  assert.ok(assistantMsg1.navigationFallbacks.some(f => f.reason === "revision_changed" && f.plugin === "inventory"));

  // Restore revision, then revoke navigation access for EDITOR_A:
  // Re-reading via `recover` MUST downgrade the hint to `access_denied` fallback!
  state.externalState.inventoryItems[0].revision = "inv-r1";
  state.navRevokedActors.add(EDITOR_A);
  const afterAccessRevoke = await env.call({
    action: "recover",
    siteScope: SITE_A,
    actorId: EDITOR_A,
    requestId: "req-nav-1",
  });
  assert.equal(afterAccessRevoke.json.message.navigationHints, undefined);
  assert.ok(afterAccessRevoke.json.message.navigationFallbacks.some(f => f.reason === "access_denied" && f.plugin === "inventory"));
  assert.equal(state.mutations, 0);
});

test("cold-wake EmDashPiDurableAgent.alarm() prunes expired receipts without creating tables on untouched objects", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cold-alarm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Untouched DO (no pi_conv_receipts table yet): alarm() must NOT create any tables.
  const emptyStore = createSqliteDoStorage(join(dir, "empty.sqlite"));
  t.after(() => emptyStore.close());
  const emptyAgent = new EmDashPiDurableAgent(emptyStore.ctx, {});
  await emptyAgent.alarm();
  const emptyTables = emptyStore.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  assert.deepEqual(emptyTables, []);

  // 2. Existing DO with pi_conv_receipts containing expired + active rows:
  // A fresh (cold) EmDashPiDurableAgent (with `this.conversations` undefined) prunes ONLY expired rows.
  const populatedStore = createSqliteDoStorage(join(dir, "populated.sqlite"));
  t.after(() => populatedStore.close());
  const now = Date.now();
  populatedStore.db.exec(`
    CREATE TABLE pi_conv_receipts (
      receipt_key TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      site_scope TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      state TEXT NOT NULL,
      error_code TEXT,
      assistant_message_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  populatedStore.db
    .prepare(
      `INSERT INTO pi_conv_receipts
        (receipt_key, request_id, conversation_id, site_scope, actor_id, state, error_code, assistant_message_id, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'completed', NULL, NULL, ?, ?, ?)`,
    )
    .run("k-expired", "req-old", "conv_00000000000000000000000000000001", SITE_A, EDITOR_A, now - 10_000, now - 10_000, now - 1_000);
  populatedStore.db
    .prepare(
      `INSERT INTO pi_conv_receipts
        (receipt_key, request_id, conversation_id, site_scope, actor_id, state, error_code, assistant_message_id, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'completed', NULL, NULL, ?, ?, ?)`,
    )
    .run("k-active", "req-new", "conv_00000000000000000000000000000001", SITE_A, EDITOR_A, now, now, now + 60_000);

  const coldAgent = new EmDashPiDurableAgent(populatedStore.ctx, {});
  await coldAgent.alarm();

  const remaining = populatedStore.db.prepare("SELECT request_id FROM pi_conv_receipts").all().map(r => r.request_id);
  assert.deepEqual(remaining, ["req-new"]);
});
