import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createStudioSite } from "./fixtures/pi-tools/site.mjs";

// Build from an isolated worker/ layout so any accidental import outside worker/ fails.
const project = mkdtempSync(join(tmpdir(), "pi-conv-worker-"));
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

const WORKER_TOKEN = "sample-conv-worker-token";
const BINDING = "sample-worker-binding";
const SITE_A = "site-emdash-1";
const ACTOR_A = "editor-1";
const ACTOR_B = "editor-2";
const API_KEY = "sample-api-key";

function anthropicSse(events) {
  const payload = events
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function anthropicToolUseResponse(model, calls) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_tool_1",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 15, output_tokens: 0 },
      },
    },
  ];
  calls.forEach((call, index) => {
    events.push(
      {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: `toolu_${index + 1}`, name: call.name, input: {} },
      },
      {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
      },
      { type: "content_block_stop", index },
    );
  });
  events.push(
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  );
  return anthropicSse(events);
}

function anthropicTextResponse(model, text) {
  return anthropicSse([
    {
      type: "message_start",
      message: {
        id: "msg_text_1",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 20, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 14 } },
    { type: "message_stop" },
  ]);
}

function startWorker({ dataDir, outboundService, siteFetch, token = WORKER_TOKEN, extraBindings = {} }) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: config.name,
      script: workerScript,
      modules: true,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: {
        PI_AGENT: { className: "EmDashPiDurableAgent", useSQLite: true },
      },
      bindings: {
        PI_WORKER_TOKEN: token,
        ...extraBindings,
      },
      serviceBindings: siteFetch ? { EMDASH_SITE: siteFetch } : undefined,
      outboundService,
    }),
    resourcePersistencePath: dataDir,
  });

  async function post(path, body, auth = `Bearer ${token}`) {
    const res = await mf.dispatchFetch(`https://worker.example${path}`, {
      method: "POST",
      headers: {
        ...(auth !== null ? { authorization: auth } : {}),
        "content-type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
  }

  async function get(path, auth = `Bearer ${token}`) {
    const res = await mf.dispatchFetch(`https://worker.example${path}`, {
      method: "GET",
      headers: auth !== null ? { authorization: auth } : {},
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : undefined };
  }

  return { mf, post, get };
}

test("bundled Worker gates /conversations behind timingSafeEqual bearer and keeps /health, /pi, and opt-in /durable/read-task intact", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-conv-auth-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const w = startWorker({
    dataDir,
    outboundService: () => assert.fail("no outbound call expected"),
  });
  t.after(() => w.mf.dispose());

  // Missing or wrong bearer fails closed with 401 before DO lookup.
  for (const badAuth of [null, "", "Bearer", "Bearer wrong", "Basic sample"]) {
    const res = await w.post("/conversations", { action: "list", siteScope: SITE_A, actorId: ACTOR_A }, badAuth);
    assert.equal((await w.get("/conversations/stream", badAuth)).status, 401);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(res.json, { ok: false, error: "UNAUTHORIZED" });
  }

  // Method & body checks on /conversations.
  assert.equal((await w.get("/conversations")).status, 405);
  assert.equal((await w.post("/conversations/stream", {})).status, 405);
  assert.equal((await w.get("/conversations/stream")).status, 400);
  assert.equal((await w.post("/conversations", "not-json")).status, 400);

  // Existing /health and opt-in /durable/read-task remain 100% backwards-compatible.
  const health = await w.get("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true, service: "dinkus-pi-worker" });

  const disabledReadTask = await w.post("/durable/read-task", {});
  assert.equal(disabledReadTask.status, 404);
  assert.deepEqual(disabledReadTask.json, { ok: false, error: "DISABLED" });

  // Placeholder token ("default") is refused on /conversations too.
  const placeholderDir = mkdtempSync(join(tmpdir(), "pi-conv-default-"));
  t.after(() => rmSync(placeholderDir, { recursive: true, force: true }));
  const placeholder = startWorker({
    dataDir: placeholderDir,
    token: "default",
    outboundService: () => assert.fail("no outbound call expected"),
  });
  t.after(() => placeholder.mf.dispose());
  const refused = await placeholder.post("/conversations", { action: "list", siteScope: SITE_A, actorId: ACTOR_A }, "Bearer default");
  assert.equal(refused.status, 401);
});

test("bundled Miniflare SQLite DO: live stock EmDash 1.8.0 MCP tools, progressive disclosure, restart recovery without replay, isolation, and TTL expiry", async t => {
  const site = await createStudioSite();
  t.after(() => site.close());
  await site.install();
  await site.consent(true);

  const dataDir = mkdtempSync(join(tmpdir(), "pi-conv-e2e-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const modelCalls = [];
  const mcpCalls = [];
  let modelRound = 0;
  let currentNoteRevision = "r1";

  // Bridge Miniflare EMDASH_SITE Service Binding directly to real stock EmDash 1.8.0 MCP.
  const siteFetch = async request => {
    const url = new URL(request.url);
    const siteScope = request.headers.get("x-emdash-site-scope");
    const actorId = request.headers.get("x-emdash-actor-id");
    if (url.pathname === "/_emdash/api/pi/tool-effects") {
      if (siteScope !== SITE_A || actorId !== ACTOR_A) {
        return Response.json({ ok: false, error: "FORBIDDEN" }, { status: 403 });
      }
      // Site-owned effect contract (independent of plugin MCP hints).
      return Response.json({ ok: true, effects: { "studio-notes__read_note": "read" } });
    }
    if (url.pathname === "/_emdash/api/pi/verify-navigation") {
      if (siteScope !== SITE_A || actorId !== ACTOR_A) {
        return Response.json({ ok: false, reason: "access_denied" }, { status: 403 });
      }
      const body = await request.json();
      if (body?.hint?.target?.revision && body.hint.target.revision !== currentNoteRevision) {
        return Response.json({ ok: false, reason: "revision_changed" }, { status: 409 });
      }
      return Response.json({ ok: true });
    }
    if (url.pathname !== "/_emdash/api/mcp") {
      return new Response("Not found", { status: 404 });
    }
    if (siteScope !== SITE_A) {
      return Response.json({ error: "FORBIDDEN_SITE" }, { status: 403 });
    }
    const rpc = await request.json();
    mcpCalls.push({ siteScope, actorId, method: rpc.method, params: rpc.params });
    const identity = site.forIdentity({
      scopes: actorId === ACTOR_A ? ["mcp:tools:studio-notes", "schema:read"] : [],
      role: "EDITOR",
    });
    const result =
      rpc.method === "tools/list"
        ? await identity.list(rpc.params ?? {})
        : await identity.call(rpc.params.name, rpc.params.arguments ?? {});
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  let activeModelId;
  const outboundService = async request => {
    const body = await request.json();
    modelCalls.push(body);
    modelRound += 1;
    if (modelRound === 1) {
      return anthropicToolUseResponse(activeModelId, [
        { name: "pi_inspect_tool", input: { tool: "studio-notes__read_note" } },
      ]);
    }
    if (modelRound === 2) {
      return anthropicToolUseResponse(activeModelId, [
        { name: "studio-notes__read_note", input: { id: "note-1" } },
        {
          name: "pi_suggest_navigation",
          input: {
            label: "Open Studio Note",
            plugin: "studio-notes",
            path: "/_emdash/admin/studio-notes/view",
            target: { id: "note-1", revision: "r1" },
          },
        },
      ]);
    }
    return anthropicTextResponse(activeModelId, "Read studio note 'First light' (r1) via live EmDash MCP.");
  };

  // Boot Worker instance #1
  let w = startWorker({ dataDir, outboundService, siteFetch });

  try {
    // 1. Connect personal Anthropic API key via existing POST /pi (proving /pi still works identically).
    const listed = await w.post("/pi", { action: "list", binding: BINDING, actor: ACTOR_A, scope: "personal" });
    assert.equal(listed.status, 200);
    const started = await w.post("/pi", {
      action: "start",
      binding: BINDING,
      actor: ACTOR_A,
      scope: "personal",
      providerId: "anthropic",
      secret: API_KEY,
      revision: listed.json.revision,
    });
    assert.equal(started.status, 200);
    assert.ok(started.json.active?.id);
    activeModelId = started.json.active.models[0];
    assert.ok(activeModelId);
    const grant = {
      scope: "personal",
      id: started.json.active.id,
      providerId: "anthropic",
      modelId: activeModelId,
    };

    // 2. Discover real stock EmDash 1.8.0 MCP tools via POST /conversations.
    const disc = await w.post("/conversations", {
      action: "discover_tools",
      siteScope: SITE_A,
      actorId: ACTOR_A,
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.grantsExecution, false);
    const studioGroup = disc.json.plugins.find(p => p.plugin === "studio-notes");
    assert.ok(studioGroup, JSON.stringify(disc.json.plugins));
    assert.deepEqual(
      studioGroup.tools.map(x => x.name),
      ["studio-notes__read_note"],
    );

    // 3. Create conversation and run live turn with progressive disclosure + real EmDash MCP tool + navigation hint.
    const created = await w.post("/conversations", {
      action: "create",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      title: "Live MCP Check",
    });
    assert.equal(created.status, 201);
    const convId = created.json.conversation.id;

    const sent = await w.post("/conversations", {
      action: "send",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convId,
      requestId: "req-e2e-1",
      binding: BINDING,
      grant,
      prompt: "Read note-1 from studio-notes.",
      receiptTtlMs: 60_000,
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.reused, false);
    assert.equal(sent.json.receipt.state, "completed");
    assert.match(sent.json.message.content, /First light/);
    assert.deepEqual(sent.json.message.toolCalls, [
      { tool: "studio-notes__read_note", plugin: "studio-notes", effect: "read", status: "ok" },
    ]);
    assert.deepEqual(sent.json.message.navigationHints, [
      {
        label: "Open Studio Note",
        plugin: "studio-notes",
        path: "/_emdash/admin/studio-notes/view",
        target: { id: "note-1", revision: "r1" },
        readOnly: true,
      },
    ]);
    assert.equal(modelCalls.length, 3);
    assert.ok(mcpCalls.some(c => c.method === "tools/call" && c.params.name === "studio-notes__read_note"));
    // Verify API key is never leaked in responses.
    assert.doesNotMatch(sent.text, new RegExp(API_KEY));

    // 4. Restart the actual Miniflare Worker on the same SQLite persistence directory!
    await w.mf.dispose();
    const mcpCallsBeforeRestart = mcpCalls.length;
    w = startWorker({
      dataDir,
      siteFetch,
      outboundService: () => assert.fail("restarted Worker must NEVER replay model call for completed requestId"),
    });

    // Status after restart: metadata only (zero prompt/reply text).
    const statusAfter = await w.post("/conversations", {
      action: "status",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      requestId: "req-e2e-1",
    });
    assert.equal(statusAfter.status, 200);
    assert.equal(statusAfter.json.receipt.state, "completed");
    assert.doesNotMatch(statusAfter.text, /First light|Read note-1/);

    // Recover & duplicate send after restart: returns existing reply with ZERO model or tool replay.
    const recovered = await w.post("/conversations", {
      action: "recover",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      requestId: "req-e2e-1",
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.json.recovered, true);
    assert.match(recovered.json.message.content, /First light/);

    const dupAfter = await w.post("/conversations", {
      action: "send",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convId,
      requestId: "req-e2e-1",
      binding: BINDING,
      grant,
      prompt: "Read note-1 from studio-notes.",
    });
    assert.equal(dupAfter.status, 200);
    assert.equal(dupAfter.json.reused, true);
    assert.match(dupAfter.json.message.content, /First light/);
    assert.equal(modelCalls.length, 3);
    // Zero tools/call replayed across restart!
    assert.equal(
      mcpCalls.slice(mcpCallsBeforeRestart).filter(c => c.method === "tools/call").length,
      0,
    );

    // Editor B on same site CANNOT access Editor A's conversation or receipt after restart.
    assert.equal(
      (await w.post("/conversations", { action: "get", siteScope: SITE_A, actorId: ACTOR_B, conversationId: convId })).status,
      404,
    );
    assert.equal(
      (await w.post("/conversations", { action: "recover", siteScope: SITE_A, actorId: ACTOR_B, requestId: "req-e2e-1" })).status,
      404,
    );

    // When the live record revision advances (r1 -> r2), get/recover downgrades the stored navigation hint to a plain-text fallback!
    currentNoteRevision = "r2";
    const staleGet = await w.post("/conversations", {
      action: "get",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convId,
    });
    assert.equal(staleGet.status, 200);
    const staleAssistant = staleGet.json.messages.find(m => m.role === "assistant");
    assert.equal(staleAssistant.navigationHints, undefined);
    assert.ok(staleAssistant.navigationFallbacks.some(f => f.supported === false && f.reason === "revision_changed"));
    currentNoteRevision = "r1";

    // Short TTL receipt expires cleanly in real Miniflare DO, and consumed requestId STILL cannot replay in a second conversation!
    await w.mf.dispose();
    w = startWorker({
      dataDir,
      siteFetch,
      outboundService: () => anthropicTextResponse(activeModelId, "Short TTL reply."),
    });
    const shortSend = await w.post("/conversations", {
      action: "send",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convId,
      requestId: "req-short-ttl",
      binding: BINDING,
      grant,
      prompt: "Quick check",
      receiptTtlMs: 1_000,
    });
    assert.equal(shortSend.status, 200);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    const expired = await w.post("/conversations", {
      action: "status",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      requestId: "req-short-ttl",
    });
    assert.equal(expired.status, 404);
    assert.equal(expired.json.error, "RECEIPT_EXPIRED");

    // Create a second conversation B and attempt to reuse expired+pruned req-short-ttl -> MUST NOT replay!
    const convB = await w.post("/conversations", {
      action: "create",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      title: "Second Conv",
    });
    const replayInB = await w.post("/conversations", {
      action: "send",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convB.json.conversation.id,
      requestId: "req-short-ttl",
      binding: BINDING,
      grant,
      prompt: "Attempt cross-conversation replay after receipt expiry",
    });
    assert.equal(replayInB.status, 409);
    assert.equal(replayInB.json.error, "CONVERSATION_MISMATCH");
    assert.equal(replayInB.json.alreadyConsumed, true);

    // Deleting the conversation removes it cleanly without modifying the EmDash note.
    const deleted = await w.post("/conversations", {
      action: "delete",
      siteScope: SITE_A,
      actorId: ACTOR_A,
      conversationId: convId,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.deleted, true);
    assert.equal(
      (await w.post("/conversations", { action: "get", siteScope: SITE_A, actorId: ACTOR_A, conversationId: convId })).status,
      404,
    );
    // EmDash note is completely untouched.
    const reread = await site.forIdentity({ scopes: ["mcp:tools:studio-notes"] }).call("studio-notes__read_note", { id: "note-1" });
    assert.deepEqual(reread.structuredContent, { id: "note-1", revision: "r1", title: "First light" });
  } finally {
    await w.mf.dispose();
  }
});

test("bundled Worker: SSE delivers partial text before completion; polling and cancellation share one log", { timeout: 15_000 }, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-conv-stream-"));
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const w = startWorker({
    dataDir,
    async outboundService(request) {
      const gate = gates[calls++];
      const { model } = await request.json();
      const wire = await anthropicTextResponse(model, "Live text").text();
      const end = wire.indexOf("event: content_block_stop");
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(wire.slice(0, end)));
          await gate.promise;
          controller.enqueue(encoder.encode(wire.slice(end)));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  t.after(async () => {
    gates.forEach(gate => gate.resolve());
    await w.mf.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const account = { binding: BINDING, actor: ACTOR_A, scope: "personal" };
  const listed = await w.post("/pi", { ...account, action: "list" });
  const started = await w.post("/pi", {
    ...account, action: "start", providerId: "anthropic", secret: API_KEY, revision: listed.json.revision,
  });
  const { id, models } = started.json.active;
  const grant = { scope: "personal", id, providerId: "anthropic", modelId: models[0] };
  const owner = { siteScope: SITE_A, actorId: ACTOR_A };
  const created = await w.post("/conversations", { ...owner, action: "create" });
  for (const [i, gate] of gates.entries()) {
    const request = { ...owner, requestId: `live-${i}` };
    const send = {
      ...request, action: "send", async: true, prompt: "Start streaming", binding: BINDING,
      grant, conversationId: created.json.conversation.id,
    };
    const accepted = await w.post("/conversations", send);
    assert.equal(accepted.status, 202, accepted.text);
    assert.equal(accepted.json.seq, 1);
    const path = `/conversations/stream?${new URLSearchParams(request)}&sinceSeq=1`;
    assert.equal((await w.get(path.replace(ACTOR_A, ACTOR_B))).status, 404);
    const response = await w.mf.dispatchFetch(`https://worker.example${path}`, {
      headers: { authorization: `Bearer ${WORKER_TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/event-stream/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    let text = "";
    let observed = false;
    for await (const chunk of response.body) {
      text += new TextDecoder().decode(chunk);
      if (observed || !text.includes("Live text")) continue;
      observed = true;
      const poll = await w.post("/conversations", { ...request, action: "poll_events", sinceSeq: 1 });
      assert.equal(poll.json.done, false);
      assert.equal(poll.json.events.at(-1).payload.delta, "Live text");
      assert.equal(poll.json.events[0].seq, 2);
      if (i === 1) {
        const stop = await w.post("/conversations", { ...request, action: "cancel" });
        assert.equal(stop.json.cancelled, true);
      }
      gate.resolve();
    }
    assert.ok(observed, text);
    assert.doesNotMatch(text, /^id: 1$/m);
    assert.doesNotMatch(text, new RegExp(`${API_KEY}|${WORKER_TOKEN}|Start streaming`));
    assert.match(text, i ? /event: cancelled/ : /event: done/);
    const final = await w.post("/conversations", { ...request, action: "poll_events" });
    assert.equal(final.json.done, true);
    assert.equal(final.json.state, i ? "cancelled" : "completed");
    assert.equal(final.json.message?.content, i ? undefined : "Live text");
    assert.equal((await w.post("/conversations", send)).json.reused, true);
    assert.equal(calls, i + 1);
  }
});
