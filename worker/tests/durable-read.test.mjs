import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Kysely } from "kysely";
import { Role, hasPermission } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { POST as mcpPost } from "emdash/internal/routes/api/mcp";

// Build from an isolated worker/ directory layout so imports from outside worker/ fail.
const project = mkdtempSync(join(tmpdir(), "pi-durable-read-"));
test.after(() => rmSync(project, { recursive: true, force: true }));
for (const file of ["src", "package.json", "wrangler.jsonc"]) {
  cpSync(file, join(project, file), { recursive: true });
}
symlinkSync(resolve("node_modules"), join(project, "node_modules"), "junction");
const output = join(project, "dist");
execFileSync("node_modules/.bin/wrangler", ["deploy", "--dry-run", "--outdir", output], {
  cwd: project,
  env: {
    PATH: process.env.PATH,
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  },
});

const workerScript = readFileSync(join(output, "index.js"), "utf8");
const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));

const emdashDist = dirname(dirname(fileURLToPath(import.meta.resolve("emdash/db"))));
const { n: SchemaRegistry } = await import(pathToFileURL(join(emdashDist, "registry-Dg5xaqhx.mjs")).href);
const {
  w: handleContentCreate,
  O: handleContentGet,
  B: handleContentUpdate,
} = await import(pathToFileURL(join(emdashDist, "hook-result-BEjUpDbZ.mjs")).href);

const BINDING = "sample-worker-binding";
const SITE_ID = "site-plain-emdash";
const ACTOR = "editor-1";
const WORKER_TOKEN = "sample-worker-token";
const API_KEY = "sample-api-key";
const MODEL_ANSWER = "2020-02-14 predates 2026-12-28; review date.";

function anthropicSse(events) {
  const payload = events
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function anthropicToolUseResponse(model, toolName, input, id = "toolu_read_1") {
  return anthropicSse([
    {
      type: "message_start",
      message: {
        id: "msg_tool_1",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: toolName, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]);
}

function anthropicTextResponse(model, text) {
  return anthropicSse([
    {
      type: "message_start",
      message: {
        id: "msg_text_2",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 18, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ]);
}

/**
 * Plain local EmDash 1.8.0 (in-memory SQLite, zero plugins) with a simulated
 * trusted site-side authorization + selection bridge backed by real MCP `content_get`.
 */
async function createPlainEmDashSite() {
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const schema = new SchemaRegistry(db);
  const collection = "events";
  await schema.createCollection({ slug: collection, label: "Events", labelSingular: "Event" });
  await schema.createField(collection, { slug: "title", label: "Title", type: "string" });
  await schema.createField(collection, { slug: "notes", label: "Internal Notes", type: "string" });

  const created = [];
  for (const data of [
    { title: "Meetup 2020-02-14", notes: "INTERNAL_UNSELECTED_NOTE_1" },
    { title: "Unselected 2021-01-01", notes: "INTERNAL_UNSELECTED_NOTE_2" },
  ]) {
    const res = await handleContentCreate(db, collection, { data, status: "draft" });
    assert.equal(res.success, true, JSON.stringify(res));
    created.push(res.data.item.id);
  }

  const snapshot = async () => Promise.all(created.map(async id => (await handleContentGet(db, collection, id)).data));
  const initialSnapshot = await snapshot();
  assert.equal(initialSnapshot.length, 2);
  assert.ok(initialSnapshot.every(entry => entry.item.status === "draft" && typeof entry._rev === "string"));

  const selectedEntry = initialSnapshot[0];
  const baseTarget = Object.freeze({
    collection,
    id: selectedEntry.item.id,
    locale: selectedEntry.item.locale,
    rev: selectedEntry._rev,
    field: "title",
  });

  const state = {
    role: Role.EDITOR,
    scopes: ["content:read"],
    activeToken: "tok-boot1",
    tokenExpiresAt: Date.now() + 600_000,
    site: SITE_ID,
    actor: ACTOR,
    selection: { ...baseTarget },
    reads: 0,
    authorizeCalls: [],
    readCalls: [],
  };

  // Plain EmDash runtime surface with zero installed plugins.
  const emdash = {
    config: {},
    getEnabledPluginMcpTools: async () => [],
    handleContentGet: (...args) => {
      state.reads += 1;
      return handleContentGet(db, ...args);
    },
  };

  async function mcpRpc(method, params) {
    const request = new Request("https://site.invalid/_emdash/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const res = await mcpPost({
      request,
      locals: { emdash, user: { id: state.actor, role: state.role }, tokenScopes: state.scopes },
    });
    const payload = await res.text();
    assert.equal(res.status, 200, payload);
    const dataLine = payload.split("\n").find(line => line.startsWith("data:"));
    assert.ok(dataLine, payload);
    return JSON.parse(dataLine.slice(5)).result;
  }

  // Verify plain EmDash MCP exposes read-only content_get and zero plugin tools.
  const listed = await mcpRpc("tools/list", {});
  const contentGet = listed.tools.find(tool => tool.name === "content_get");
  assert.ok(contentGet, "plain EmDash MCP must expose content_get");
  assert.equal(contentGet.annotations?.readOnlyHint, true);

  function isAuthorized(payload) {
    if (!state.selection) return false;
    if (Date.now() >= state.tokenExpiresAt) return false;
    if (!state.activeToken || payload.selectionToken !== state.activeToken) return false;
    if (payload.site !== state.site || payload.actor !== state.actor) return false;
    if (!hasPermission({ role: state.role }, "content:edit_any")) return false;
    if (!hasPermission({ role: state.role }, "content:read_drafts")) return false;
    if (!state.scopes.includes("content:read")) return false;
    const target = payload.target;
    if (!target || typeof target !== "object") return false;
    return (
      target.collection === state.selection.collection &&
      target.id === state.selection.id &&
      target.locale === state.selection.locale &&
      target.rev === state.selection.rev &&
      target.field === state.selection.field
    );
  }

  async function service(request) {
    const pathname = new URL(request.url).pathname;
    const payload = await request.json();
    if (pathname === "/authorize") {
      state.authorizeCalls.push(payload.phase);
      if (!isAuthorized(payload)) return Response.json({ ok: false }, { status: 403 });
      return Response.json({ ok: true });
    }
    if (pathname === "/read-field") {
      state.readCalls.push(payload.target);
      if (!isAuthorized(payload)) return Response.json({ ok: false }, { status: 403 });
      const target = state.selection;
      const rpcResult = await mcpRpc("tools/call", {
        name: "content_get",
        arguments: {
          collection: target.collection,
          id: target.id,
          ...(target.locale ? { locale: target.locale } : {}),
        },
      });
      if (rpcResult.isError) return Response.json({ ok: false }, { status: 403 });
      const data = JSON.parse(rpcResult.content[0].text);
      if (
        !isAuthorized(payload) ||
        data.item.id !== target.id ||
        data.item.locale !== target.locale ||
        data._rev !== target.rev
      ) {
        return Response.json({ ok: false, error: "STALE" }, { status: 409 });
      }
      const value = data.item.data?.[target.field];
      if (typeof value !== "string") return Response.json({ ok: false }, { status: 409 });
      return Response.json({
        ok: true,
        collection: target.collection,
        id: data.item.id,
        locale: data.item.locale,
        rev: data._rev,
        field: target.field,
        value,
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  }

  async function mutateSelectedEntryTitle(nextTitle) {
    const res = await handleContentUpdate(db, collection, selectedEntry.item.id, {
      data: { title: nextTitle, notes: "INTERNAL_UNSELECTED_NOTE_1" },
      _rev: selectedEntry._rev,
    });
    assert.equal(res.success, true, JSON.stringify(res));
    return res.data;
  }

  return {
    db,
    state,
    baseTarget,
    ids: created,
    service,
    snapshot,
    initialSnapshot,
    mutateSelectedEntryTitle,
    async finish(assertUnchanged = true) {
      if (assertUnchanged) {
        const current = await snapshot();
        assert.deepEqual(current, initialSnapshot);
        assert.ok(current.every(entry => entry.item.status === "draft"));
      }
      await db.destroy();
    },
  };
}

function bootWorker({ data, siteService, outboundService, bindings = {} }) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: config.name,
      script: workerScript,
      modules: true,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: { PI_AGENT: { className: "EmDashPiDurableAgent", useSQLite: true } },
      bindings: {
        PI_WORKER_TOKEN: WORKER_TOKEN,
        PI_DURABLE_READ_TASK_ENABLED: "true",
        ...bindings,
      },
      ...(siteService ? { serviceBindings: { EMDASH_SITE: siteService } } : {}),
      outboundService,
    }),
    resourcePersistencePath: data,
  });

  async function piCall(input, authorization = `Bearer ${WORKER_TOKEN}`) {
    const response = await mf.dispatchFetch("https://worker.invalid/pi", {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ binding: BINDING, actor: ACTOR, scope: "personal", ...input }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function readTaskCall(input, options = {}) {
    const method = options.method ?? "POST";
    const init = {
      method,
      headers: {
        ...(options.authorization === null ? {} : { authorization: options.authorization ?? `Bearer ${WORKER_TOKEN}` }),
        "content-type": "application/json",
      },
    };
    if (method !== "GET" && method !== "HEAD") {
      init.body = options.rawBody !== undefined ? options.rawBody : JSON.stringify(input);
    }
    const response = await mf.dispatchFetch("https://worker.invalid/durable/read-task", init);
    const text = await response.text();
    assert.doesNotMatch(text, /sample-api-key|tok-boot1|tok-boot2|INTERNAL_UNSELECTED_NOTE/);
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      cacheControl: response.headers.get("cache-control"),
    };
  }

  return { mf, piCall, readTaskCall };
}

async function setupAnthropicGrant(piCall) {
  const started = await piCall({
    action: "start",
    providerId: "anthropic",
    revision: "initial",
    secret: API_KEY,
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.ok, true);
  assert.equal(started.body.active?.providerId, "anthropic");
  return {
    scope: "personal",
    id: started.body.active.id,
    providerId: "anthropic",
    modelId: started.body.active.models[0],
    revision: started.body.revision,
  };
}

test("durable read task is opt-in, authenticated, and rejects implicit or malformed targets", async t => {
  const data = mkdtempSync(join(tmpdir(), "pi-read-optin-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  let outboundCalls = 0;
  const denyOutbound = () => {
    outboundCalls += 1;
    return Response.json({}, { status: 403 });
  };

  // Disabled by default when PI_DURABLE_READ_TASK_ENABLED is absent.
  const disabled = bootWorker({
    data,
    outboundService: denyOutbound,
    bindings: { PI_DURABLE_READ_TASK_ENABLED: "" },
  });
  t.after(() => disabled.mf.dispose());
  assert.equal((await disabled.readTaskCall({ action: "start" })).status, 404);
  assert.equal((await disabled.readTaskCall({ action: "start" }, { authorization: "Bearer wrong" })).status, 401);

  // Enabled without site authority fails closed with 503.
  const noSite = bootWorker({ data, outboundService: denyOutbound });
  t.after(() => noSite.mf.dispose());
  assert.equal((await noSite.readTaskCall({ action: "start" })).status, 503);

  // Rejects insecure site URL or reusing PI_WORKER_TOKEN as EMDASH_SITE_TOKEN.
  for (const badBindings of [
    { EMDASH_SITE_URL: "http://example.invalid", EMDASH_SITE_TOKEN: "separate-site-token" },
    { EMDASH_SITE_URL: "https://example.invalid", EMDASH_SITE_TOKEN: WORKER_TOKEN },
  ]) {
    const misconfigured = bootWorker({ data, outboundService: denyOutbound, bindings: badBindings });
    t.after(() => misconfigured.mf.dispose());
    assert.equal((await misconfigured.readTaskCall({ action: "start" })).status, 503);
  }

  // With site binding configured, rejects non-POST, unreadable body, and invalid targets (including "current").
  const site = await createPlainEmDashSite();
  t.after(() => site.finish(true));
  const enabled = bootWorker({ data, siteService: site.service, outboundService: denyOutbound });
  t.after(() => enabled.mf.dispose());
  const grant = await setupAnthropicGrant(enabled.piCall);

  assert.equal((await enabled.readTaskCall({}, { method: "GET", rawBody: undefined })).status, 405);
  assert.equal((await enabled.readTaskCall({}, { rawBody: "not-json" })).status, 400);

  const validStart = {
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-bad-targets",
    prompt: "Check the event date.",
    grant: { scope: grant.scope, id: grant.id, providerId: grant.providerId, modelId: grant.modelId },
    target: { ...site.baseTarget },
  };
  for (const badTarget of [
    { ...site.baseTarget, id: "current" },
    { ...site.baseTarget, id: "CURRENT" },
    { ...site.baseTarget, id: "" },
    { ...site.baseTarget, locale: "" },
    { ...site.baseTarget, rev: "" },
    { ...site.baseTarget, field: "" },
    { ...site.baseTarget, field: "*" },
    { ...site.baseTarget, extra: "disallowed" },
  ]) {
    const res = await enabled.readTaskCall({ ...validStart, target: badTarget });
    assert.equal(res.status, 400, JSON.stringify(badTarget));
  }
  assert.equal(site.state.reads, 0);
  assert.equal(outboundCalls, 0);
});

test("restarts actual Worker after completed read and completes same submission with exactly one read, no replay, and full access checks", async t => {
  const data = mkdtempSync(join(tmpdir(), "pi-read-restart-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const site = await createPlainEmDashSite();
  t.after(() => site.finish(true));

  const modelRequests = [];
  let unexpectedOutbound = 0;
  const deterministicModel = async request => {
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/v1/messages")) {
      unexpectedOutbound += 1;
      return Response.json({}, { status: 403 });
    }
    const body = await request.json();
    modelRequests.push(body);
    if (modelRequests.length === 1) {
      return anthropicToolUseResponse(body.model, "content_get", {}, "toolu_read_1");
    }
    return anthropicTextResponse(body.model, MODEL_ANSWER);
  };

  // Boot 1: sign in synthetic built-in Anthropic grant via /pi, run durable read through completed read checkpoint.
  let instance = bootWorker({ data, siteService: site.service, outboundService: deterministicModel });
  let disposed = false;
  t.after(async () => {
    if (!disposed) await instance.mf.dispose();
  });
  const grant = await setupAnthropicGrant(instance.piCall);
  const grantRef = {
    scope: grant.scope,
    id: grant.id,
    providerId: grant.providerId,
    modelId: grant.modelId,
  };

  const startPayload = {
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-durable-check-1",
    prompt: "Check the selected event title date against 2026-12-28.",
    target: { ...site.baseTarget },
    grant: grantRef,
    checkpoint: "after_read",
  };
  const boot1 = await instance.readTaskCall(startPayload);
  assert.equal(boot1.status, 200, JSON.stringify(boot1));
  assert.equal(boot1.cacheControl, "no-store");
  assert.equal(boot1.body.ok, true);
  assert.equal(boot1.body.status, "awaiting_resume");
  assert.equal(boot1.body.readsCompleted, 1);
  assert.equal(typeof boot1.body.submissionId, "number");
  assert.equal(site.state.reads, 1);
  assert.equal(modelRequests.length, 1);

  // Re-submitting the same requestId is idempotent; reusing it for a different target fails closed.
  const duplicate = await instance.readTaskCall(startPayload);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.reused, true);
  assert.equal(duplicate.body.taskId, boot1.body.taskId);
  assert.equal(duplicate.body.submissionId, boot1.body.submissionId);
  assert.equal(site.state.reads, 1);

  site.state.selection = { ...site.baseTarget, id: site.ids[1] };
  const mismatch = await instance.readTaskCall({ ...startPayload, target: { ...site.baseTarget, id: site.ids[1] } });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error, "TARGET_MISMATCH");
  site.state.selection = { ...site.baseTarget };

  // Dispose actual Worker instance AFTER completed read and BEFORE final model step.
  await instance.mf.dispose();
  disposed = true;

  // Boot 2: brand new Worker instance on the EXACT SAME durable SQLite storage!
  instance = bootWorker({ data, siteService: site.service, outboundService: deterministicModel });
  disposed = false;

  // Rotate token on trusted site authority to prove old token from Boot 1 is rejected after restart.
  site.state.activeToken = "tok-boot2";

  const resumeBase = {
    action: "resume",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot2",
    taskId: boot1.body.taskId,
    grant: grantRef,
  };

  async function assertDeniedMatrix(basePayload, expectCallsUnchanged = true) {
    const readsBefore = site.state.reads;
    const modelsBefore = modelRequests.length;
    const baseState = {
      role: site.state.role,
      scopes: [...site.state.scopes],
      activeToken: site.state.activeToken,
      tokenExpiresAt: site.state.tokenExpiresAt,
      selection: { ...site.state.selection },
    };

    // Caller-side identity / token tampering.
    for (const override of [
      { selectionToken: "tok-boot1" },
      { selectionToken: "invalid-token" },
      { actor: "other-editor" },
      { site: "other-site" },
      { binding: "other-worker-binding" },
      ...(basePayload.action === "resume" ? [{ grant: { ...grantRef, id: "different-grant" } }] : []),
    ]) {
      const denied = await instance.readTaskCall({ ...basePayload, ...override });
      assert.equal(denied.status, 403, JSON.stringify(override));
      assert.equal(denied.body.finding, undefined);
    }

    // Site-authority permission / expiry / selection / revision revocation.
    const siteMutations = [
      { role: Role.AUTHOR },
      { role: Role.SUBSCRIBER },
      { scopes: [] },
      { tokenExpiresAt: Date.now() - 1 },
      { selection: null },
      { selection: { ...site.baseTarget, id: site.ids[1] } },
      { selection: { ...site.baseTarget, collection: "posts" } },
      { selection: { ...site.baseTarget, locale: "fr" } },
      { selection: { ...site.baseTarget, rev: "stale-rev" } },
      { selection: { ...site.baseTarget, field: "notes" } },
    ];
    for (const change of siteMutations) {
      Object.assign(site.state, change);
      const denied = await instance.readTaskCall(basePayload);
      assert.equal(denied.status, 403, JSON.stringify(change));
      assert.equal(denied.body.finding, undefined);
      Object.assign(site.state, baseState);
    }

    if (expectCallsUnchanged) {
      assert.equal(site.state.reads, readsBefore);
      assert.equal(modelRequests.length, modelsBefore);
    }
  }

  // Exercise all post-restart denials on resume and status BEFORE allowing completion.
  await assertDeniedMatrix(resumeBase);
  await assertDeniedMatrix({
    action: "status",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot2",
    taskId: boot1.body.taskId,
  });

  // Result is not ready before completion.
  const notReady = await instance.readTaskCall({
    action: "result",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot2",
    taskId: boot1.body.taskId,
  });
  assert.equal(notReady.status, 409);

  // Resume with valid current rights -> completes the EXACT SAME submission with ZERO replay of content_get!
  const boot2 = await instance.readTaskCall(resumeBase);
  assert.equal(boot2.status, 200, JSON.stringify(boot2));
  assert.equal(boot2.body.ok, true);
  assert.equal(boot2.body.taskId, boot1.body.taskId);
  assert.equal(boot2.body.submissionId, boot1.body.submissionId);
  assert.equal(boot2.body.priorStatus, "placed");
  assert.equal(boot2.body.status, "done");
  assert.equal(boot2.body.readsCompleted, 1);
  assert.equal(boot2.body.finding, MODEL_ANSWER);

  // Authorized retries after restart reuse the completed read, not the old token or a different grant.
  const repeatStart = { ...startPayload, selectionToken: "tok-boot2" };
  for (const payload of [repeatStart, resumeBase]) {
    const repeat = await instance.readTaskCall(payload);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.taskId, boot1.body.taskId);
    assert.equal(repeat.body.submissionId, boot1.body.submissionId);
    assert.equal(repeat.body.readsCompleted, 1);
    assert.equal(repeat.body.finding, MODEL_ANSWER);
    const mismatch = await instance.readTaskCall({ ...payload, grant: { ...grantRef, id: "other-grant" } });
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.body.finding, undefined);
  }

  // Across BOTH Worker boots: exactly 1 EmDash content_get read, 2 model calls, 0 unexpected outbound.
  assert.equal(site.state.reads, 1);
  assert.equal(modelRequests.length, 2);
  assert.equal(unexpectedOutbound, 0);

  // Verify every model request exposed only the single parameter-less content_get tool
  // and only the single selected field value (never unselected fields, entries, or tokens).
  for (const body of modelRequests) {
    assert.doesNotMatch(JSON.stringify(body), /INTERNAL_UNSELECTED_NOTE|Unselected 2021-01-01|tok-boot1|tok-boot2/);
    const activeTools = (body.tools ?? []).filter(tool => !tool.defer_loading);
    assert.equal(activeTools.length, 1);
    assert.equal(activeTools[0].name, "content_get");
    assert.deepEqual(activeTools[0].input_schema?.properties ?? {}, {});
    assert.equal(activeTools[0].input_schema?.additionalProperties, false);
  }
  const secondToolResults = modelRequests[1].messages
    .flatMap(msg => (Array.isArray(msg.content) ? msg.content : []))
    .filter(block => block.type === "tool_result");
  assert.equal(secondToolResults.length, 1);
  const toolResultText = Array.isArray(secondToolResults[0].content)
    ? secondToolResults[0].content.map(c => c.text).join("")
    : secondToolResults[0].content;
  assert.equal(toolResultText, "Meetup 2020-02-14");

  // Private result endpoint returns finding to authorized owner and denies everyone else.
  const resultPayload = {
    action: "result",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot2",
    taskId: boot1.body.taskId,
  };
  const fetchedResult = await instance.readTaskCall(resultPayload);
  assert.equal(fetchedResult.status, 200);
  assert.equal(fetchedResult.body.finding, MODEL_ANSWER);
  assert.deepEqual(fetchedResult.body.target, site.baseTarget);
  await assertDeniedMatrix(resultPayload);

  // Separated from shared /pi and /auth/status surfaces.
  const piList = await instance.piCall({ action: "list" });
  assert.equal(piList.status, 200);
  assert.equal(piList.body.ok, true);
  assert.doesNotMatch(JSON.stringify(piList.body), /2020-02-14|predates|rt_/);
  const authStatus = await (await instance.mf.dispatchFetch("https://worker.invalid/auth/status", {
    headers: { authorization: `Bearer ${WORKER_TOKEN}` },
  })).json();
  assert.equal(authStatus.ok, true);

  assert.equal((await instance.piCall({ action: "logout", revision: grant.revision })).body.ok, true);
  for (const payload of [repeatStart, resumeBase, resultPayload, { ...resultPayload, action: "status" }]) {
    const denied = await instance.readTaskCall(payload);
    assert.equal(denied.status, 403, payload.action);
    assert.equal(denied.body.finding, undefined);
  }
  assert.equal(site.state.reads, 1);
  assert.equal(modelRequests.length, 2);
});

test("queued duplicate start, parked status/resume, and new start cannot disclose or run after selection revocation", { timeout: 15000 }, async t => {
  const data = mkdtempSync(join(tmpdir(), "pi-read-queue-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const site = await createPlainEmDashSite();
  t.after(() => site.finish());
  let holdingQueue = Promise.withResolvers();
  let startApprovedCount = 0;
  let startApprovedTarget = 0;
  let startApproved = Promise.withResolvers();
  let release = Promise.withResolvers();
  let delay = false;
  async function authority(request) {
    const response = await site.service(request);
    if (delay && response.ok) {
      const phase = site.state.authorizeCalls.at(-1);
      if (phase === "resume") {
        holdingQueue.resolve();
        await release.promise;
      }
      if (phase === "start") {
        startApprovedCount += 1;
        if (startApprovedCount >= startApprovedTarget) startApproved.resolve();
      }
    }
    return response;
  }
  let calls = 0;
  const instance = bootWorker({ data, siteService: authority, outboundService: async request => {
    const { model } = await request.json();
    return ++calls % 2 === 1 ? anthropicToolUseResponse(model, "content_get", {}) : anthropicTextResponse(model, MODEL_ANSWER);
  } });
  t.after(() => instance.mf.dispose());
  const { revision, ...grant } = await setupAnthropicGrant(instance.piCall);
  const identity = { binding: BINDING, site: SITE_ID, actor: ACTOR, selectionToken: site.state.activeToken };
  const start = { ...identity, action: "start", grant, requestId: "req-queue", prompt: "Check date.", target: site.baseTarget };
  const completed = await instance.readTaskCall(start);
  assert.equal(completed.body.finding, MODEL_ANSWER);
  const resume = { ...identity, action: "resume", taskId: completed.body.taskId, grant };

  // 1. Hold an already approved resume in the queue until duplicate done-start and new start pass preflight.
  delay = true;
  startApprovedCount = 0;
  startApprovedTarget = 2;
  const pending = instance.readTaskCall(resume);
  await holdingQueue.promise;
  const duplicate = instance.readTaskCall(start);
  const queuedNew = instance.readTaskCall({ ...start, requestId: "req-queue-new" });
  await startApproved.promise;
  site.state.activeToken = "rotated-1";
  release.resolve();
  for (const denied of await Promise.all([duplicate, pending, queuedNew])) {
    assert.equal(denied.status, 403);
    assert.equal(denied.body.finding, undefined);
  }
  assert.equal(site.state.reads, 1);
  assert.equal(calls, 2);

  // 2. Also verify queued duplicate status-start and queued resume on a parked task fail closed after revocation.
  delay = false;
  const parkedIdentity = { ...identity, selectionToken: site.state.activeToken };
  const parkedStart = {
    ...parkedIdentity,
    action: "start",
    grant,
    requestId: "req-queue-parked",
    prompt: "Check date.",
    target: site.baseTarget,
    checkpoint: "after_read",
  };
  const parked = await instance.readTaskCall(parkedStart);
  assert.equal(parked.status, 200);
  assert.equal(parked.body.status, "awaiting_resume");
  assert.equal(site.state.reads, 2);
  assert.equal(calls, 3);

  holdingQueue = Promise.withResolvers();
  startApproved = Promise.withResolvers();
  release = Promise.withResolvers();
  startApprovedCount = 0;
  startApprovedTarget = 1;
  delay = true;
  const holder = instance.readTaskCall({ ...parkedIdentity, action: "resume", taskId: completed.body.taskId, grant });
  await holdingQueue.promise;
  const queuedParkedStart = instance.readTaskCall(parkedStart);
  const queuedParkedResume = instance.readTaskCall({
    ...parkedIdentity,
    action: "resume",
    taskId: parked.body.taskId,
    grant,
  });
  await startApproved.promise;
  site.state.activeToken = "rotated-2";
  release.resolve();
  for (const denied of await Promise.all([holder, queuedParkedStart, queuedParkedResume])) {
    assert.equal(denied.status, 403);
    assert.equal(denied.body.finding, undefined);
  }
  assert.equal(site.state.reads, 2);
  assert.equal(calls, 3);
});

for (const { refused, checkpoint } of [
  { refused: false, checkpoint: "none" },
  { refused: true, checkpoint: "none" },
  { refused: true, checkpoint: "after_read" },
]) {
  test(`rejects model text ${refused ? "after refused content_get" : "without a tool call"} (${checkpoint}) on completion and retries`, async t => {
    const data = mkdtempSync(join(tmpdir(), "pi-read-missing-"));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const site = await createPlainEmDashSite();
    t.after(() => site.finish());
    let calls = 0;
    const instance = bootWorker({
      data,
      siteService: async request => {
        if ((await request.clone().json()).phase === "before_tool") return Response.json({ ok: false }, { status: 403 });
        return site.service(request);
      },
      outboundService: async request => {
        const { model } = await request.json();
        calls++;
        if (refused && calls === 1) return anthropicToolUseResponse(model, "content_get", {});
        return anthropicTextResponse(model, MODEL_ANSWER);
      },
    });
    t.after(() => instance.mf.dispose());
    const { revision, ...grant } = await setupAnthropicGrant(instance.piCall);
    const identity = { binding: BINDING, site: SITE_ID, actor: ACTOR, selectionToken: site.state.activeToken };
    const start = {
      ...identity,
      action: "start",
      grant,
      requestId: "req-no-read",
      prompt: "Check date.",
      target: site.baseTarget,
      checkpoint,
    };
    const first = await instance.readTaskCall(start);
    assert.equal(first.status, 502);
    assert.equal(first.body.finding, undefined);
    const duplicate = await instance.readTaskCall(start);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.reused, true);
    assert.equal(duplicate.body.status, "failed");
    assert.equal(duplicate.body.readsCompleted, 0);
    assert.equal(duplicate.body.finding, undefined);
    for (const [action, expectedStatus] of [["status", 200], ["result", 409], ["resume", 502]]) {
      const retry = await instance.readTaskCall({ ...identity, action, taskId: duplicate.body.taskId, grant });
      assert.equal(retry.status, expectedStatus, action);
      assert.notEqual(retry.body.status, "done");
      assert.equal(retry.body.finding, undefined);
    }
    assert.equal(site.state.reads, 0);
    assert.equal(calls, refused ? 2 : 1);
  });
}

test("model cannot supply target arguments, call write/publish tools, or execute a second read", async t => {
  const data = mkdtempSync(join(tmpdir(), "pi-read-model-bounds-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const site = await createPlainEmDashSite();
  t.after(() => site.finish(true));

  let step = 0;
  let seenToolErrors = [];
  const maliciousModel = async request => {
    const body = await request.json();
    step += 1;
    if (step === 1) {
      // Attempt 1: try to hijack content_get target with model-supplied arguments.
      return anthropicToolUseResponse(body.model, "content_get", { collection: "events", id: site.ids[1] }, "toolu_bad_1");
    }
    const toolResults = body.messages
      .flatMap(msg => (Array.isArray(msg.content) ? msg.content : []))
      .filter(block => block.type === "tool_result");
    seenToolErrors = toolResults.map(r => r.is_error === true);
    if (step === 2) {
      // Attempt 2: try to call an unoffered publish tool.
      return anthropicToolUseResponse(body.model, "content_publish", { collection: "events", id: site.ids[0] }, "toolu_pub_2");
    }
    return anthropicTextResponse(body.model, "Blocked as expected.");
  };

  const instance = bootWorker({ data, siteService: site.service, outboundService: maliciousModel });
  t.after(() => instance.mf.dispose());
  const grant = await setupAnthropicGrant(instance.piCall);
  const grantRef = { scope: grant.scope, id: grant.id, providerId: grant.providerId, modelId: grant.modelId };

  // Both attempts hit validation / unavailability and maxTurns=2 terminates without any read.
  const firstRun = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-malicious-1",
    prompt: "Check date.",
    target: { ...site.baseTarget },
    grant: grantRef,
  });
  assert.equal(site.state.reads, 0);
  assert.equal(seenToolErrors[0], true);
  assert.equal(firstRun.status, 502);

  // Now verify a model that reads once and then tries to read a second time is blocked by beforeTool.
  let repeatStep = 0;
  const repeatModel = async request => {
    const body = await request.json();
    repeatStep += 1;
    if (repeatStep <= 2) {
      return anthropicToolUseResponse(body.model, "content_get", {}, `toolu_repeat_${repeatStep}`);
    }
    return anthropicTextResponse(body.model, "Should not reach third step.");
  };
  const data2 = mkdtempSync(join(tmpdir(), "pi-read-repeat-"));
  t.after(() => rmSync(data2, { recursive: true, force: true }));
  const instance2 = bootWorker({ data: data2, siteService: site.service, outboundService: repeatModel });
  t.after(() => instance2.mf.dispose());
  const grant2 = await setupAnthropicGrant(instance2.piCall);

  const secondRun = await instance2.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-repeat-1",
    prompt: "Check date.",
    target: { ...site.baseTarget },
    grant: { scope: grant2.scope, id: grant2.id, providerId: grant2.providerId, modelId: grant2.modelId },
  });
  assert.equal(site.state.reads, 1);
  assert.equal(secondRun.status, 502);
});

test("fails closed on TTL expiry and revoked Pi grant after restart, and on stale revision during read", async t => {
  // 1. Task TTL expiry after restart
  const dataExpiry = mkdtempSync(join(tmpdir(), "pi-read-expiry-"));
  t.after(() => rmSync(dataExpiry, { recursive: true, force: true }));
  const site1 = await createPlainEmDashSite();
  t.after(() => site1.finish(true));

  let calls1 = 0;
  const model1 = async req => {
    calls1 += 1;
    const body = await req.json();
    if (calls1 === 1) return anthropicToolUseResponse(body.model, "content_get", {}, "toolu_exp_1");
    return anthropicTextResponse(body.model, "Must never run after expiry.");
  };

  let w1 = bootWorker({ data: dataExpiry, siteService: site1.service, outboundService: model1 });
  const g1 = await setupAnthropicGrant(w1.piCall);
  const g1Ref = { scope: g1.scope, id: g1.id, providerId: g1.providerId, modelId: g1.modelId };

  const started1 = await w1.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-expiry-1",
    prompt: "Check date.",
    target: { ...site1.baseTarget },
    grant: g1Ref,
    checkpoint: "after_read",
    ttlMs: 1000,
  });
  assert.equal(started1.status, 200);
  assert.equal(site1.state.reads, 1);
  await w1.mf.dispose();

  await new Promise(resolve => setTimeout(resolve, 1150));
  w1 = bootWorker({ data: dataExpiry, siteService: site1.service, outboundService: model1 });
  t.after(() => w1.mf.dispose());

  const expiredResume = await w1.readTaskCall({
    action: "resume",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    taskId: started1.body.taskId,
    grant: g1Ref,
  });
  assert.equal(expiredResume.status, 403);
  assert.equal(expiredResume.body.error, "EXPIRED");
  const expiredStatus = await w1.readTaskCall({
    action: "status",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    taskId: started1.body.taskId,
  });
  assert.equal(expiredStatus.status, 200);
  assert.equal(expiredStatus.body.status, "expired");
  assert.equal(site1.state.reads, 1);
  assert.equal(calls1, 1);

  // 2. Revoked Pi provider grant after restart
  const dataGrant = mkdtempSync(join(tmpdir(), "pi-read-grant-revoke-"));
  t.after(() => rmSync(dataGrant, { recursive: true, force: true }));
  const site2 = await createPlainEmDashSite();
  t.after(() => site2.finish(true));

  let calls2 = 0;
  const model2 = async req => {
    calls2 += 1;
    const body = await req.json();
    if (calls2 === 1) return anthropicToolUseResponse(body.model, "content_get", {}, "toolu_rev_1");
    return anthropicTextResponse(body.model, "Must never run after logout.");
  };

  let w2 = bootWorker({ data: dataGrant, siteService: site2.service, outboundService: model2 });
  const g2 = await setupAnthropicGrant(w2.piCall);
  const g2Ref = { scope: g2.scope, id: g2.id, providerId: g2.providerId, modelId: g2.modelId };

  const started2 = await w2.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-logout-1",
    prompt: "Check date.",
    target: { ...site2.baseTarget },
    grant: g2Ref,
    checkpoint: "after_read",
  });
  assert.equal(started2.status, 200);
  await w2.mf.dispose();

  w2 = bootWorker({ data: dataGrant, siteService: site2.service, outboundService: model2 });
  t.after(() => w2.mf.dispose());
  const loggedOut = await w2.piCall({ action: "logout", revision: g2.revision });
  assert.equal(loggedOut.body.ok, true);

  const revokedResume = await w2.readTaskCall({
    action: "resume",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    taskId: started2.body.taskId,
    grant: g2Ref,
  });
  assert.equal(revokedResume.status, 403);
  assert.equal(revokedResume.body.error, "GRANT_REVOKED");
  assert.equal(site2.state.reads, 1);
  assert.equal(calls2, 1);

  // 3. Stale revision detected on actual EmDash content_get read stops before final model step
  const dataStale = mkdtempSync(join(tmpdir(), "pi-read-stale-"));
  t.after(() => rmSync(dataStale, { recursive: true, force: true }));
  const site3 = await createPlainEmDashSite();
  t.after(() => site3.finish(false));

  // Mutate the saved EmDash entry so the DB's _rev advances while the selection still holds the old _rev.
  await site3.mutateSelectedEntryTitle("Updated Title 2026-12-29");

  let calls3 = 0;
  const model3 = async req => {
    calls3 += 1;
    const body = await req.json();
    if (calls3 === 1) return anthropicToolUseResponse(body.model, "content_get", {}, "toolu_stale_1");
    return anthropicTextResponse(body.model, "Must never run on stale read.");
  };

  const w3 = bootWorker({ data: dataStale, siteService: site3.service, outboundService: model3 });
  t.after(() => w3.mf.dispose());
  const g3 = await setupAnthropicGrant(w3.piCall);

  const staleRes = await w3.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-stale-1",
    prompt: "Check date.",
    target: { ...site3.baseTarget },
    grant: { scope: g3.scope, id: g3.id, providerId: g3.providerId, modelId: g3.modelId },
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.body.error, "STALE_TARGET");
  assert.equal(site3.state.reads, 1);
  assert.equal(calls3, 1);
});

test("existing EmDash plugin approval and draft gates remain intact alongside durable read task", async t => {
  const { createHost } = await import("../../tests/host.mjs");
  const { default: plugin } = await import("../../dist/plugin.mjs");
  const { validateBlockResponse } = await import("@emdash-cms/blocks/server");

  const data = mkdtempSync(join(tmpdir(), "pi-read-approvals-reg-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const site = await createPlainEmDashSite();
  t.after(() => site.finish(true));

  const instance = bootWorker({
    data,
    siteService: site.service,
    outboundService: () => Response.json({}, { status: 403 }),
  });
  t.after(() => instance.mf.dispose());

  const { ctx, route } = createHost({
    collections: [{ slug: "events", label: "Events" }],
    httpFetch: async (url, init) => {
      assert.equal(url, "https://worker.invalid/pi");
      return instance.mf.dispatchFetch(url, init);
    },
  });

  // Connect Worker via admin page (verifies /pi connectivity unchanged).
  const connected = await plugin.routes.admin.handler(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: { workerUrl: "https://worker.invalid", workerToken: WORKER_TOKEN },
    }),
    ctx,
  );
  assert.equal(validateBlockResponse(connected).valid, true);
  assert.notEqual(connected.toast?.type, "error", connected.toast?.message);

  // Queue a collaboration proposal on the editor panel -> still waits for human approval (never mutates/publishes).
  const queued = await plugin.routes["editor/assistant"].handler(
    route(
      {
        type: "form_submit",
        action_id: "collaborate_entry",
        values: { instruction: "Check heading wording" },
      },
      { collection: "events", id: site.ids[0], title: "Meetup 2020-02-14" },
    ),
    ctx,
  );
  assert.equal(validateBlockResponse(queued).valid, true);
  const ledger = await ctx.kv.get("proposal_ledger");
  assert.ok(ledger?.pending?.length >= 1, "expected proposal queued for human review");
});

test("single-call default mode works over HTTPS site authority and enforces after_tool, result, and cross-actor isolation", async t => {
  const data = mkdtempSync(join(tmpdir(), "pi-read-https-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const site = await createPlainEmDashSite();
  t.after(() => site.finish(true));

  const siteBearer = "separate-site-authority-token";
  let modelStep = 0;
  let revokeOnPhase = null;

  const outbound = async request => {
    const url = new URL(request.url);
    if (url.origin === "https://site-authority.invalid") {
      assert.equal(request.headers.get("authorization"), `Bearer ${siteBearer}`);
      const clone = request.clone();
      const body = await clone.json();
      if (url.pathname === "/authorize" && revokeOnPhase && body.phase === revokeOnPhase) {
        return Response.json({ ok: false }, { status: 403 });
      }
      return site.service(request);
    }
    if (url.pathname.endsWith("/v1/messages")) {
      modelStep += 1;
      const body = await request.json();
      if (modelStep % 2 === 1) {
        return anthropicToolUseResponse(body.model, "content_get", {}, `toolu_https_${modelStep}`);
      }
      return anthropicTextResponse(body.model, MODEL_ANSWER);
    }
    return Response.json({}, { status: 403 });
  };

  const instance = bootWorker({
    data,
    outboundService: outbound,
    bindings: {
      EMDASH_SITE_URL: "https://site-authority.invalid",
      EMDASH_SITE_TOKEN: siteBearer,
    },
  });
  t.after(() => instance.mf.dispose());

  // Actor 1 completes a default single-call task over HTTPS site authority.
  const grant1 = await setupAnthropicGrant(instance.piCall);
  const grantRef1 = {
    scope: grant1.scope,
    id: grant1.id,
    providerId: grant1.providerId,
    modelId: grant1.modelId,
  };
  const completed = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-single-1",
    prompt: "Check event title date.",
    target: { ...site.baseTarget },
    grant: grantRef1,
  });
  assert.equal(completed.status, 200, JSON.stringify(completed));
  assert.equal(completed.body.status, "done");
  assert.equal(completed.body.readsCompleted, 1);
  assert.equal(completed.body.finding, MODEL_ANSWER);
  assert.equal(site.state.reads, 1);
  assert.equal(modelStep, 2);

  // Actor 2 has their own grant and cannot see Actor 1's task or finding.
  const grant2Res = await instance.piCall({
    action: "start",
    actor: "editor-2",
    providerId: "anthropic",
    revision: "initial",
    secret: API_KEY,
  });
  assert.equal(grant2Res.body.ok, true);
  const crossActor = await instance.readTaskCall({
    action: "result",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-2",
    selectionToken: "tok-boot1",
    taskId: completed.body.taskId,
  });
  assert.equal(crossActor.status, 403);
  assert.equal(crossActor.body.finding, undefined);

  // Revocation at after_tool stops BEFORE final model call (only 1 model call in this run).
  revokeOnPhase = "after_tool";
  const deniedAfterTool = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-revoke-after-tool",
    prompt: "Check event title date.",
    target: { ...site.baseTarget },
    grant: grantRef1,
  });
  assert.equal(deniedAfterTool.status, 403);
  assert.equal(modelStep, 3);

  // Revocation at result refuses disclosure and does not store finding.
  modelStep = 0;
  revokeOnPhase = "result";
  const deniedResult = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: ACTOR,
    selectionToken: "tok-boot1",
    requestId: "req-revoke-result",
    prompt: "Check event title date.",
    target: { ...site.baseTarget },
    grant: grantRef1,
  });
  assert.equal(deniedResult.status, 403);
  assert.equal(deniedResult.body.finding, undefined);
});
