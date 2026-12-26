import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";

const admin = plugin.routes.admin.handler;
const editorPanel = plugin.routes["editor/assistant"].handler;

function createHost({
  role = 50,
  initialConnection = null,
  initialProposals = [],
  initialKv = {},
  httpFetch,
  collections = [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Blog Posts" },
  ],
} = {}) {
  const stored = new Map();
  if (initialConnection) {
    stored.set("connection", { value: JSON.stringify(initialConnection), revision: "1" });
  }
  const kv = new Map();
  let revisions = 1;
  const putKv = (name, value) => {
    const revision = String(++revisions);
    kv.set(name, { value, revision });
    return revision;
  };
  if (initialProposals.length > 0) {
    putKv("pending_proposals", initialProposals);
  }
  for (const [name, value] of Object.entries(initialKv)) {
    putKv(name, value);
  }
  const ctx = {
    plugin: { id: "dinkus-pi", version: "0.0.0" },
    site: { url: "https://site.example.test", name: "Example Site", locale: "en" },
    schema: {
      listCollections: async () => collections,
    },
    settings: {
      get: async name => stored.get(name)?.value ?? null,
      delete: async name => stored.delete(name),
      getVersioned: async name => stored.get(name) ?? null,
      compareAndSet: async (name, revision, value) => {
        if ((stored.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = String(++revisions);
        stored.set(name, { value, revision: nextRevision });
        return { applied: true, revision: nextRevision };
      },
    },
    kv: {
      get: async name => kv.get(name)?.value ?? null,
      getVersioned: async name => kv.get(name) ?? null,
      set: async (name, value) => {
        putKv(name, value);
      },
      delete: async name => kv.delete(name),
      compareAndSet: async (name, revision, value) => {
        if ((kv.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = putKv(name, value);
        return { applied: true, revision: nextRevision };
      },
      compareAndDelete: async (name, revision) => {
        if (kv.get(name)?.revision !== revision) return { applied: false };
        kv.delete(name);
        return { applied: true };
      },
    },
    http: {
      fetch: httpFetch ?? (async () => Response.json({ ok: true })),
    },
    log: { error() {}, info() {}, warn() {}, debug() {} },
  };
  const route = (input, entry = undefined) => ({
    input,
    ui: { surface: entry ? "editor-panel" : "admin-page", locale: "en", direction: "ltr", ...(entry ? { entry } : {}) },
    user: { id: "u1", email: "owner@example.test", name: "Owner", role, createdAt: "" },
    request: { url: "https://site.example.test/_emdash/api/plugins/dinkus-pi/admin", method: "POST", headers: {} },
  });
  return { ctx, route, stored, kv };
}

test("refuses callers below Editor role with valid Block Kit", async () => {
  const { ctx, route } = createHost({ role: 10 });
  const response = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(response));
  assert.equal(response.blocks[1].type, "banner");
  assert.equal(response.blocks[1].title, "Permission denied");
});

test("renders 1-Click Deploy to Cloudflare button and dynamic collection toggles on setup", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [
      { slug: "pages", label: "Pages" },
      { slug: "case_studies", label: "Case Studies" },
    ],
  });
  const initial = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(initial));
  const colsBlock = initial.blocks.find(b => b.type === "columns");
  assert.ok(colsBlock);
  const emptyCard = colsBlock.columns[0].find(b => b.type === "empty");
  assert.ok(emptyCard);
  assert.equal(emptyCard.actions[0].type, "link");
  assert.equal(emptyCard.actions[0].label, "1-Click Deploy Pi Worker to Cloudflare");
  assert.equal(
    emptyCard.actions[0].target.url,
    "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/pi/tree/main/worker",
  );

  const form = colsBlock.columns[1].find(b => b.type === "form" && b.block_id === "pi-connect-form");
  assert.ok(form);
  const checkboxField = form.fields.find(f => f.action_id === "enabledCollections");
  assert.ok(checkboxField);
  assert.equal(checkboxField.options.some(o => o.value === "case_studies"), true);

  const connected = await admin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi-assistant.example.workers.dev",
        model: "openai-codex/gpt-6.1-sol:high",
        authorityMode: "propose_with_approval",
        enabledCollections: ["pages"],
      },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(connected));
  assert.equal(connected.toast?.type, "success");
});

test("stores steering notes locally and supports enabled editor collections", async () => {
  const { ctx, route } = createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-assistant.example.workers.dev",
      model: "openai-codex/gpt-6.1-sol:high",
      workerToken: "pi_do_test_token_123",
      authorityMode: "propose_with_approval",
      enabledCollections: ["pages"],
    },
  });

  const started = await admin(
    route({
      type: "form_submit",
      action_id: "ask_agent",
      values: { prompt: "Summarize SEO gaps across landing pages" },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(started));
  const tabBlock = started.blocks.find(b => b.type === "tab");
  assert.ok(tabBlock);
  const assistantCols = tabBlock.panels[0].blocks.find(b => b.type === "columns");
  assert.ok(assistantCols);
  assert.equal(
    assistantCols.columns[1].some(b => b.type === "form" && b.block_id === "pi-steer-form"),
    true,
  );

  const steered = await admin(
    route({
      type: "form_submit",
      action_id: taskActions(started).note.action_id,
      values: { steerMessage: "Prioritize the About page" },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(steered));
  assert.equal(steered.toast?.type, "info");

  const pagesPanel = await editorPanel(
    route({ type: "panel_load" }, { collection: "pages", id: "about", locale: "en", version: 1 }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(pagesPanel));
  assert.equal(pagesPanel.blocks.some(b => b.type === "form" && b.block_id === "pi-entry-form"), true);
});

test("the admin reports a local credential save without claiming a live connection", async () => {
  const { ctx, route } = createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-assistant.example.workers.dev",
      model: "openai-codex/gpt-6.1-sol:high",
      workerToken: "default",
      authorityMode: "propose_with_approval",
      enabledCollections: ["pages"],
    },
  });

  const savedKey = await admin(
    route({
      type: "form_submit",
      action_id: "save_subscription_key",
      values: {
        providerId: "openai-codex",
        apiKey: "sk-test-subscription-token",
      },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(savedKey));
  assert.equal(savedKey.toast?.type, "success");
  const statsBlock = savedKey.blocks.find(b => b.type === "stats");
  assert.ok(statsBlock);
  assert.equal(statsBlock.items[0].value, "Saved (openai-codex)");
  assert.match(savedKey.toast.message, /saved.*locally/i);
});

function connectedHost(overrides = {}, options = {}) {
  return createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "anthropic/claude-opus-4.6:high",
      workerToken: "example",
      authorityMode: "read_only",
      enabledCollections: ["pages"],
      ...overrides,
    },
    ...options,
  });
}

async function waitUntil(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("timed out waiting for condition");
}

test("rejects an Anthropic code whose state does not match the stored PKCE verifier", async () => {
  const calls = [];
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "anthropic",
          flow: "pkce_code",
          verificationUri: "https://claude.ai/oauth/authorize",
          verifier: "verifier-a",
          intervalSeconds: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 2,
        },
      },
      httpFetch: async (url, init) => {
        calls.push({ url: String(url), body: String(init?.body ?? "") });
        return Response.json({ access_token: "should-not-store", refresh_token: "r", expires_in: 3600 });
      },
    },
  );
  const response = await admin(
    route({
      type: "form_submit",
      action_id: "complete_anthropic_oauth",
      values: { authorizationCode: "code-a#verifier-b" },
    }),
    ctx,
  );
  assert.equal(response.toast?.type, "error");
  assert.match(response.toast?.message ?? "", /state/i);
  assert.equal(calls.length, 0);
  const pending = await ctx.kv.get("pending_oauth");
  assert.equal(pending?.verifier, "verifier-a");
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth, undefined);
});

test("keeps a device session pending only for authorization_pending and fails closed on access_denied", async () => {
  const denied = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 3,
        },
      },
      httpFetch: async () => Response.json({ error: "access_denied" }, { status: 400 }),
    },
  );
  const deniedResponse = await admin(denied.route({ type: "block_action", action_id: "poll_oauth_device", value: "3" }), denied.ctx);
  assert.equal(deniedResponse.toast?.type, "error");
  assert.doesNotMatch(deniedResponse.toast?.message ?? "", /still waiting/i);
  assert.equal(await denied.ctx.kv.get("pending_oauth"), null);

  const pending = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 3,
        },
      },
      httpFetch: async () => Response.json({ error: "authorization_pending" }, { status: 400 }),
    },
  );
  const pendingResponse = await admin(
    pending.route({ type: "block_action", action_id: "poll_oauth_device", value: "3" }),
    pending.ctx,
  );
  assert.match(pendingResponse.toast?.message ?? "", /still waiting/i);
  assert.equal((await pending.ctx.kv.get("pending_oauth"))?.deviceCode, "device-1");
});

test("does not store an OAuth success or clear the session when the token body has no access token", async () => {
  const { ctx, route } = connectedHost(
    {
      subscriptionAuth: {
        providerId: "openai-codex",
        authType: "oauth",
        label: "OpenAI",
        connectedAt: "2026-01-01",
        access: "kept-access",
        refresh: "kept-refresh",
        expires: Date.now() + 60_000,
        generation: 4,
      },
    },
    {
      initialKv: {
        pending_oauth: {
          providerId: "xai",
          flow: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.x.ai/device",
          deviceCode: "device-1",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 5,
        },
      },
      httpFetch: async () => Response.json({ token_type: "Bearer" }),
    },
  );
  const response = await admin(route({ type: "block_action", action_id: "poll_oauth_device", value: "5" }), ctx);
  assert.notEqual(response.toast?.type, "success");
  assert.equal((await ctx.kv.get("pending_oauth"))?.deviceCode, "device-1");
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.access, "kept-access");
});

test("a mismatched model never sends the prompt or refreshes the wrong provider", async () => {
  for (const [model, providerId] of [
    ["openai-codex/gpt-6.1-sol:high", "anthropic"],
    ["anthropic/claude-opus-4.6:high", "openai-codex"],
    ["xai/grok-4.7:high", "anthropic"],
  ]) {
    const calls = [];
    const host = connectedHost({
      model, subscriptionAuth: { providerId, authType: "oauth", access: "sample", refresh: "old", expires: 1 },
    }, {
      httpFetch: async url => { calls.push(url); return Response.json({ access_token: "fresh" }); },
    });
    const page = await ask(host, "Private store question");
    assert.deepEqual(calls, []);
    assert.equal(page.toast.type, "error");
    assert.match(page.toast.message, /model/i);
    assert.equal(await host.ctx.kv.get("active_turn"), null);
  }
});

test("a model change while refreshing stops the prompt before reservation", async () => {
  const started = Promise.withResolvers();
  const exchange = Promise.withResolvers();
  let modelCalls = 0;
  const host = connectedHost({
    workerToken: "default",
    subscriptionAuth: { providerId: "anthropic", authType: "oauth", access: "sample", refresh: "old", expires: 1 },
  }, { httpFetch: async url => {
    if (url.endsWith("/v1/oauth/token")) {
      started.resolve();
      return exchange.promise;
    }
    modelCalls++;
    return Response.json({});
  } });
  const prompt = ask(host, "Keep this local");
  await started.promise;
  const connection = JSON.parse(await host.ctx.settings.get("connection"));
  await admin(host.route({ type: "form_submit", action_id: "save_connection",
    values: { ...connection, model: "openai-codex/gpt-6.1-sol:high" } }), host.ctx);
  exchange.resolve(Response.json({ access_token: "fresh", expires_in: 3600 }));
  assert.equal((await prompt).toast.type, "error");
  assert.equal(modelCalls, 0);
  assert.equal(await host.ctx.kv.get("active_turn"), null);
});

test("a settings change during Worker sync stops a refreshed prompt before reservation", async () => {
  for (const change of [{ model: "openai-codex/gpt-6.1-sol:high" }, { workerToken: "replacement" }]) {
    const started = Promise.withResolvers();
    const sync = Promise.withResolvers();
    let modelCalls = 0;
    const host = connectedHost({
      subscriptionAuth: { providerId: "anthropic", authType: "oauth", access: "sample", refresh: "old", expires: 1 },
    }, { httpFetch: async url => {
      if (url.endsWith("/v1/oauth/token")) return Response.json({ access_token: "fresh", expires_in: 3600 });
      if (url.endsWith("/auth/store")) {
        started.resolve();
        return sync.promise;
      }
      modelCalls++;
      return Response.json({ content: [{ text: "Unexpected reply" }] });
    } });
    const prompt = ask(host, "Private question");
    await started.promise;
    const settings = JSON.parse(await host.ctx.settings.get("connection"));
    await admin(host.route({ type: "form_submit", action_id: "save_connection",
      values: { ...settings, ...change } }), host.ctx);
    sync.resolve(Response.json({ ok: true }));
    const result = await prompt;
    assert.equal(modelCalls, 0);
    assert.equal(result.toast.type, "error");
    assert.equal(await host.ctx.kv.get("active_turn"), null);
  }
});

test("sends a prompt to the signed-in provider and refreshes an expired Anthropic token once", async () => {
  const urls = [];
  let syncedVersion;
  let refreshCalls = 0;
  let releaseRefresh;
  const refreshGate = new Promise(resolve => {
    releaseRefresh = resolve;
  });
  const { ctx, route } = connectedHost(
    {
      model: "anthropic/claude-opus-4.6:high",
      subscriptionAuth: {
        providerId: "anthropic",
        authType: "oauth",
        label: "Anthropic",
        connectedAt: "2026-01-01",
        access: "expired-access",
        refresh: "refresh-1",
        expires: Date.now() - 5_000,
        generation: 2,
      },
    },
    {
      httpFetch: async (url, init) => {
        const href = String(url);
        urls.push(href);
        if (href.endsWith("/auth/store")) syncedVersion = JSON.parse(init.body).writtenAt;
        if (href.includes("chatgpt.com")) {
          return Response.json({ error: { message: "wrong host" } }, { status: 401 });
        }
        if (href.endsWith("/v1/oauth/token")) {
          refreshCalls += 1;
          if (refreshCalls === 1) await refreshGate;
          const body = String(init?.body ?? "");
          assert.match(body, /refresh-1|refresh_token/);
          return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
        }
        if (href.includes("api.anthropic.com")) {
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer access-2");
          return Response.json({ content: [{ text: "refreshed reply" }] });
        }
        return Response.json({ ok: true });
      },
    },
  );
  const first = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "First prompt" } }),
    ctx,
  );
  await waitUntil(() => refreshCalls === 1);
  const second = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Second prompt" } }),
    ctx,
  );
  const secondResponse = await Promise.race([
    second,
    new Promise((_, reject) => setTimeout(() => reject(new Error("second prompt waited on the same refresh")), 500)),
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(secondResponse.toast?.type, "info");
  releaseRefresh();
  const firstResponse = await first;
  assert.equal(firstResponse.toast?.type, "success");
  assert.equal(urls.some(url => url.includes("chatgpt.com")), false);
  assert.equal(urls.some(url => url.includes("api.anthropic.com")), true);
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.refresh, "refresh-2");
  assert.equal(stored.subscriptionAuth.access, "access-2");
  assert.ok(Number.isSafeInteger(syncedVersion));
  assert.equal(stored.subscriptionAuth.writtenAt, syncedVersion);
});

test("provider setup distinguishes this plugin from Pi login and makes no billing promise", async () => {
  const host = connectedHost();
  const page = await admin(host.route({ type: "page_load" }), host.ctx);
  const text = JSON.stringify(page.blocks);
  assert.match(text, /separately from Pi’s \/login/);
  assert.doesNotMatch(text, /auth\.json|no separate API billing|using @earendil-works\/pi-ai OAuth/);
});

test("preserves Meta OAuth field meanings on device sign-in", async () => {
  const calls = [];
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        pending_oauth: {
          providerId: "meta",
          flow: "device_code",
          userCode: "META-CODE",
          verificationUri: "https://auth.meta.com/device",
          deviceCode: "meta-device",
          intervalSeconds: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          generation: 6,
        },
      },
      httpFetch: async (url, init) => {
        const href = String(url);
        calls.push(href);
        if (href.includes("/oidc/device/token/")) {
          return Response.json({ access_token: "identity-token", refresh_token: "refresh-only", expires_in: 3600 });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    },
  );
  const response = await admin(route({ type: "block_action", action_id: "poll_oauth_device", value: "6" }), ctx);
  assert.equal(response.toast?.type, "success");
  assert.equal(await ctx.kv.get("pending_oauth"), null);
  const stored = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(stored.subscriptionAuth.access, "identity-token");
  assert.equal(stored.subscriptionAuth.refresh, "refresh-only");
  assert.match(response.toast.message, /Muse chat is not available/);
  assert.equal(calls.includes("https://api.meta.ai/muse-code/key"), false);
});

test("does not let a late prompt completion overwrite a newer active turn", async () => {
  let started = 0;
  let releaseFirst;
  const gate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  const { ctx, route } = connectedHost(
    {
      subscriptionAuth: {
        providerId: "anthropic",
        authType: "oauth",
        label: "Anthropic",
        connectedAt: "2026-01-01",
        access: "live-access",
        refresh: "live-refresh",
        expires: Date.now() + 3_600_000,
        generation: 2,
      },
    },
    {
      httpFetch: async () => {
        started += 1;
        const order = started;
        if (order === 1) await gate;
        return Response.json({ content: [{ text: `reply-${order}` }] });
      },
    },
  );
  const first = admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Prompt A" } }),
    ctx,
  );
  await waitUntil(() => started === 1);
  const second = await admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Prompt B" } }),
    ctx,
  );
  assert.match(JSON.stringify(second), /Prompt B/);
  releaseFirst();
  const original = await first;
  assert.match(JSON.stringify(original.blocks), /reply-1/);
  assert.doesNotMatch(JSON.stringify(original.blocks), /Prompt B|reply-2/);
  assert.match(original.toast.message, /task changed/i);
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn.prompt, "Prompt B");
  assert.equal(turn.lastUpdate, "reply-2");
});

test("applies both concurrent proposal decisions instead of restoring a stale queue", async () => {
  const proposals = [
    {
      proposalId: "proposal-a",
      model: "anthropic/claude-opus-4.6:high",
      summary: "A",
      targetTool: "content:collaborate",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      proposalId: "proposal-b",
      model: "anthropic/claude-opus-4.6:high",
      summary: "B",
      targetTool: "content:collaborate",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const { ctx, route } = connectedHost({}, { initialProposals: proposals });
  let releaseFirst;
  const gate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  let writes = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCas = ctx.kv.compareAndSet.bind(ctx.kv);
  ctx.kv.set = async (name, value) => {
    if (name === "proposal_ledger") {
      writes += 1;
      if (writes === 1) await gate;
    }
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    if (name === "proposal_ledger") {
      writes += 1;
      if (writes === 1) await gate;
    }
    return originalCas(name, revision, value);
  };
  const first = admin(route({ type: "block_action", action_id: "approve_proposal", value: "proposal-a" }), ctx);
  await waitUntil(() => writes === 1);
  await admin(route({ type: "block_action", action_id: "reject_proposal", value: "proposal-b" }), ctx);
  releaseFirst();
  await first;
  const ledger = await ctx.kv.get("proposal_ledger");
  assert.deepEqual(ledger.pending, []);
  assert.deepEqual(
    ledger.decisions.map(item => [item.proposal.proposalId, item.decision]),
    [
      ["proposal-a", "approved"],
      ["proposal-b", "rejected"],
    ],
  );
});

test("reports a failed connection save when the version check does not apply", async () => {
  const { ctx, route } = createHost({ role: 50 });
  ctx.settings.compareAndSet = async () => ({ applied: false });
  const response = await admin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi-durable-assistant.example.workers.dev",
        model: "openai-codex/gpt-6.1-sol:high",
        authorityMode: "read_only",
        enabledCollections: ["pages"],
      },
    }),
    ctx,
  );
  assert.notEqual(response.toast?.type, "success");
  assert.equal(await ctx.settings.get("connection"), null);
});

test("does not report a successful dispatch for a signed-in provider without a live turn path", async () => {
  const { ctx, route } = connectedHost({
    model: "google/gemini-3.1-pro:high",
    subscriptionAuth: {
      providerId: "google",
      authType: "api_key",
      label: "google",
      connectedAt: "2026-01-01",
      apiKey: "google-key",
      generation: 1,
    },
  });
  const response = await admin(
    route({ type: "form_submit", action_id: "ask_agent", values: { prompt: "Draft a headline" } }),
    ctx,
  );
  assert.notEqual(response.toast?.type, "success");
  assert.doesNotMatch(JSON.stringify(response), /Dispatched to Pi Durable DO/);
});

test("does not clear a newer active turn when an older status check finishes late", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        active_turn: {
          turnId: "turn-old",
          prompt: "Old prompt",
          status: "running",
          lastUpdate: "old",
        },
      },
    },
  );
  let releaseDelete;
  const gate = new Promise(resolve => {
    releaseDelete = resolve;
  });
  let attempts = 0;
  const originalDelete = ctx.kv.delete.bind(ctx.kv);
  const originalCompareAndDelete = ctx.kv.compareAndDelete.bind(ctx.kv);
  const pause = async name => {
    if (name !== "active_turn") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.delete = async name => {
    await pause(name);
    return originalDelete(name);
  };
  ctx.kv.compareAndDelete = async (name, revision) => {
    await pause(name);
    return originalCompareAndDelete(name, revision);
  };
  const statusCheck = admin(route({ type: "block_action", action_id: "check_status", value: "turn-old" }), ctx);
  await waitUntil(() => attempts === 1);
  await ctx.kv.set("active_turn", {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseDelete();
  await statusCheck;
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn?.prompt, "New prompt");
});

test("does not let a late steer overwrite a newer active turn", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        active_turn: {
          turnId: "turn-old",
          prompt: "Old prompt",
          status: "running",
          lastUpdate: "old",
        },
      },
    },
  );
  let releaseWrite;
  const gate = new Promise(resolve => {
    releaseWrite = resolve;
  });
  let attempts = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCompareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  const pause = async name => {
    if (name !== "active_turn") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.set = async (name, value) => {
    await pause(name);
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    await pause(name);
    return originalCompareAndSet(name, revision, value);
  };
  const steer = admin(
    route({
      type: "form_submit",
      action_id: "steer_agent_turn-old",
      values: { steerMessage: "Keep the old task" },
    }),
    ctx,
  );
  await waitUntil(() => attempts === 1);
  await originalSet("active_turn", {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseWrite();
  await steer;
  const turn = await ctx.kv.get("active_turn");
  assert.equal(turn.prompt, "New prompt");
  assert.equal(turn.status, "running");
});

test("does not restore a proposal removed while a collaboration request was saving", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialProposals: [
        {
          proposalId: "proposal-a",
          model: "anthropic/claude-opus-4.6:high",
          summary: "A",
          targetTool: "content:collaborate",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  );
  let releaseWrite;
  const gate = new Promise(resolve => {
    releaseWrite = resolve;
  });
  let attempts = 0;
  const originalSet = ctx.kv.set.bind(ctx.kv);
  const originalCompareAndSet = ctx.kv.compareAndSet.bind(ctx.kv);
  const pause = async name => {
    if (name !== "proposal_ledger") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.set = async (name, value) => {
    await pause(name);
    return originalSet(name, value);
  };
  ctx.kv.compareAndSet = async (name, revision, value) => {
    await pause(name);
    return originalCompareAndSet(name, revision, value);
  };
  const collab = editorPanel(
    route(
      {
        type: "form_submit",
        action_id: "collaborate_entry",
        values: { instruction: "Tighten the headline" },
      },
      { collection: "pages", id: "about", locale: "en", version: 1 },
    ),
    ctx,
  );
  await waitUntil(() => attempts === 1);
  await admin(route({ type: "block_action", action_id: "reject_proposal", value: "proposal-a" }), ctx);
  releaseWrite();
  await collab;
  const { pending } = await ctx.kv.get("proposal_ledger");
  assert.equal(pending.some(item => item.proposalId === "proposal-a"), false);
  assert.equal(pending.length, 1);
});

const sampleProposal = (id, extra = {}) => ({
  proposalId: id,
  model: "anthropic/claude-opus-4.6:high",
  collection: "pages",
  entryId: "about",
  summary: `pages/about: change ${id}`,
  targetTool: "content:collaborate",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const review = (host, verb, value) =>
  admin(host.route({ type: "block_action", action_id: `${verb}_proposal`, value }), host.ctx);
const collaborate = (host, instruction) =>
  editorPanel(
    host.route(
      { type: "form_submit", action_id: "collaborate_entry", values: { instruction } },
      { collection: "pages", id: "about", locale: "en", version: 1 },
    ),
    host.ctx,
  );
const approvalPanel = response => response.blocks.find(b => b.type === "tab").panels[2];

test("records the exact proposal, decision and time in the write that removes it from a legacy queue", async () => {
  for (const [verb, decision] of [
    ["approve", "approved"],
    ["reject", "rejected"],
  ]) {
    const target = sampleProposal("a", { legacyNote: "kept" });
    const other = sampleProposal("b");
    const host = connectedHost({}, { initialProposals: [target, other] });
    const writes = [];
    const originalCas = host.ctx.kv.compareAndSet;
    host.ctx.kv.compareAndSet = async (name, revision, value) => {
      writes.push(name);
      return originalCas(name, revision, value);
    };
    const before = Date.now();
    const response = await review(host, verb, "a");
    assert.doesNotThrow(() => validateBlockResponse(response));
    assert.equal(response.toast.type, "success");
    assert.match(response.toast.message, /recorded\. No content was changed/);
    assert.deepEqual(writes, ["proposal_ledger"]);

    const ledger = await host.ctx.kv.get("proposal_ledger");
    assert.equal(ledger.version, 1);
    assert.deepEqual(ledger.pending, [other]);
    assert.equal(ledger.decisions.length, 1);
    assert.deepEqual(ledger.decisions[0].proposal, target);
    assert.equal(ledger.decisions[0].decision, decision);
    assert.equal(ledger.decisions[0].reviewerId, "u1");
    assert.ok(Date.parse(ledger.decisions[0].decidedAt) >= before);

    const reloaded = await admin(host.route({ type: "page_load" }), host.ctx);
    const history = approvalPanel(reloaded).blocks.find(b => b.type === "table");
    assert.equal(history.rows[0].summary, target.summary);
    assert.equal(history.rows[0].decision.toLowerCase(), decision);
  }
});

test("a rollback submission cannot overwrite decisions or resurrect reviewed legacy IDs", async () => {
  const oldQueue = [sampleProposal("a"), sampleProposal("b")];
  const host = connectedHost({}, { initialProposals: oldQueue });
  await review(host, "approve", "a");
  // The pre-ledger editor reads only arrays and replaces the old key.
  const legacy = await host.ctx.kv.get("pending_proposals");
  await host.ctx.kv.set("pending_proposals", [
    ...(Array.isArray(legacy) ? legacy : []), sampleProposal("c"),
  ]);
  assert.match((await review(host, "reject", "a")).toast.message, /already approved/);
  assert.equal((await review(host, "reject", "c")).toast.type, "success");
  const saved = await host.ctx.kv.get("proposal_ledger");
  assert.deepEqual(saved.pending, [sampleProposal("b")]);
  assert.deepEqual(saved.decisions.map(d => d.proposal.proposalId), ["c", "a"]);
  for (let i = 0; i < 21; i++) {
    const id = `late-${i}`;
    const queue = await host.ctx.kv.get("pending_proposals");
    await host.ctx.kv.set("pending_proposals", [...queue, sampleProposal(id)]);
    assert.equal((await review(host, "approve", id)).toast.type, "success");
  }
  assert.equal((await review(host, "reject", "a")).toast.type, "error");
  assert.deepEqual((await host.ctx.kv.get("proposal_ledger")).pending, [sampleProposal("b")]);
});

test("does not report success when every versioned proposal write loses", async () => {
  const host = connectedHost({}, { initialProposals: [sampleProposal("a")] });
  let attempts = 0;
  host.ctx.kv.compareAndSet = async () => {
    attempts += 1;
    return { applied: false };
  };
  for (const verb of ["approve", "reject"]) {
    attempts = 0;
    const response = await review(host, verb, "a");
    assert.equal(attempts, 5);
    assert.equal(response.toast.type, "error");
    assert.match(approvalPanel(response).label, /\(1\)/);
  }
  attempts = 0;
  const created = await collaborate(host, "Tighten the headline");
  assert.equal(attempts, 5);
  assert.equal(created.blocks[0].variant, "error");
  assert.match(created.blocks[0].description, /nothing was saved.*Tighten the headline/);
  assert.deepEqual(await host.ctx.kv.get("pending_proposals"), [sampleProposal("a")]);
});

test("does not report success when proposal storage is missing or throws", async () => {
  const fail = async () => {
    throw new Error("storage offline");
  };
  const breakages = {
    missing: ctx => delete ctx.kv,
    "write throws": ctx => (ctx.kv.compareAndSet = fail),
    "reads throw": ctx => Object.assign(ctx.kv, { get: fail, getVersioned: fail }),
  };
  for (const [name, breakStorage] of Object.entries(breakages)) {
    const host = connectedHost({}, { initialProposals: [sampleProposal("a")] });
    breakStorage(host.ctx);
    for (const verb of ["approve", "reject"]) {
      const response = await review(host, verb, "a");
      assert.doesNotThrow(() => validateBlockResponse(response));
      assert.equal(response.toast.type, "error", name);
      if (name !== "write throws") assert.match(approvalPanel(response).label, /unavailable/, name);
    }
    const created = await collaborate(host, "Tighten the headline");
    assert.equal(created.blocks[0].variant, "error", name);
    assert.deepEqual(host.kv.get("pending_proposals").value, [sampleProposal("a")], name);
  }
});

test("does not record a decision or a proposal for empty input or an unknown ID", async () => {
  const host = connectedHost({}, { initialProposals: [sampleProposal("a")] });
  for (const value of [undefined, "", "   ", 7, "missing"]) {
    for (const verb of ["approve", "reject"]) {
      const response = await review(host, verb, value);
      assert.equal(response.toast.type, "error");
      assert.match(response.toast.message, /no decision was recorded/);
    }
  }
  for (const instruction of [undefined, "  ", "x".repeat(501)]) {
    const response = await collaborate(host, instruction);
    assert.equal(response.blocks[0].title, "Nothing was queued");
  }
  assert.deepEqual(await host.ctx.kv.get("pending_proposals"), [sampleProposal("a")]);
});

test("a lost save response leaves one review that can be recovered on another device", async () => {
  const host = connectedHost({}, { initialProposals: [sampleProposal("a")] });
  const commit = host.ctx.kv.compareAndSet;
  let writes = 0;
  host.ctx.kv.compareAndSet = async (...args) => {
    writes++;
    assert.equal((await commit(...args)).applied, true);
    throw new Error("Acknowledgement lost after write");
  };
  const first = await review(host, "approve", "a");
  assert.equal(first.toast.type, "error");
  assert.match(first.toast.message, /could not be confirmed/);
  const second = host.route({ type: "block_action", action_id: "reject_proposal", value: "a" });
  second.user.id = "u2";
  const replay = await admin(second, host.ctx);
  assert.match(replay.toast.message, /already approved/);
  assert.equal(writes, 1);
  const { decisions } = await host.ctx.kv.get("proposal_ledger");
  assert.deepEqual(decisions.map(d => [d.reviewerId, d.decision]), [["u1", "approved"]]);
});

test("does not overwrite a stored review it cannot read", async () => {
  const original = { version: 1, pending: [sampleProposal("a")], decisions: [{ unknown: true }] };
  for (const key of ["pending_proposals", "proposal_ledger"]) {
    const host = connectedHost();
    await host.ctx.kv.set(key, original);
    assert.equal((await review(host, "approve", "a")).toast.type, "error");
    assert.deepEqual(await host.ctx.kv.get(key), original);
  }
});

test("records only the first of two competing decisions on the same proposal", async () => {
  for (const [late, expectedToast] of [
    ["approve", "error"],
    ["reject", "info"],
  ]) {
    const host = connectedHost({}, { initialProposals: [sampleProposal("a")] });
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    let attempts = 0;
    const originalCas = host.ctx.kv.compareAndSet;
    host.ctx.kv.compareAndSet = async (...args) => {
      attempts += 1;
      if (attempts === 1) await gate;
      return originalCas(...args);
    };
    const loser = review(host, late, "a");
    await waitUntil(() => attempts === 1);
    const winner = await review(host, "reject", "a");
    release();
    assert.equal(winner.toast.type, "success");
    const lost = await loser;
    assert.equal(lost.toast.type, expectedToast);
    assert.match(lost.toast.message, /already rejected/);
    const { decisions } = await host.ctx.kv.get("proposal_ledger");
    assert.deepEqual(decisions.map(item => item.decision), ["rejected"]);
  }
});

test("refuses new proposals at the queue limit, keeps pending work, and stays renderable", async () => {
  const initial = Array.from({ length: 100 }, (_, index) => sampleProposal(`p${index}`));
  const host = connectedHost({}, { initialProposals: initial });
  const full = await collaborate(host, "One more");
  assert.equal(full.blocks[0].variant, "error");
  assert.match(full.blocks[0].description, /queue is full/);
  assert.deepEqual(await host.ctx.kv.get("pending_proposals"), initial);

  let response;
  for (let index = 0; index < 25; index += 1) {
    response = await review(host, "approve", `p${index}`);
    assert.equal(response.toast.type, "success");
  }
  assert.doesNotThrow(() => validateBlockResponse(response));
  assert.match(JSON.stringify(approvalPanel(response)), /oldest 20 of 75/);
  const ledger = await host.ctx.kv.get("proposal_ledger");
  assert.deepEqual(ledger.pending, initial.slice(25));
  assert.equal(ledger.decisions.length, 20);
  assert.equal(ledger.decisions[0].proposal.proposalId, "p24");

  const queued = await collaborate(host, "Now there is room");
  assert.equal(queued.blocks[0].title, "Queued for review");
  assert.equal((await host.ctx.kv.get("proposal_ledger")).pending.length, 76);
});

test("leaves unknown stored shapes untouched and keeps unreadable entries", async () => {
  const future = { version: 2, items: [sampleProposal("a")] };
  const unknown = connectedHost({}, { initialKv: { pending_proposals: future } });
  assert.equal((await review(unknown, "approve", "a")).toast.type, "error");
  assert.equal((await collaborate(unknown, "Tighten")).blocks[0].variant, "error");
  assert.deepEqual(await unknown.ctx.kv.get("pending_proposals"), future);

  const broken = { proposalId: "broken" };
  const mixed = connectedHost({}, { initialProposals: [null, broken, sampleProposal("a")] });
  const response = await review(mixed, "approve", "a");
  assert.doesNotThrow(() => validateBlockResponse(response));
  assert.equal(response.toast.type, "success");
  assert.match(JSON.stringify(approvalPanel(response)), /2 stored proposal\(s\) could not be read/);
  assert.deepEqual((await mixed.ctx.kv.get("proposal_ledger")).pending, [null, broken]);
});

function oauthButtons(page) {
  const controls = {};
  JSON.stringify(page.blocks, (_, item) => {
    if (item?.type === "button" && ["poll_oauth_device", "cancel_oauth"].includes(item.action_id)) {
      controls[item.action_id] = { type: "block_action", action_id: item.action_id, value: item.value };
    }
    return item;
  });
  return controls;
}

test("each new device sign-in renders its saved attempt on both controls", async () => {
  for (const action_id of ["start_oauth_xai", "start_oauth_openai", "start_oauth_muse"]) {
    const host = connectedHost({}, {
      httpFetch: async () => Response.json({ device_code: "sample", device_auth_id: "sample", user_code: "TEST" }),
    });
    const page = await admin(host.route({ type: "block_action", action_id }), host.ctx);
    const controls = oauthButtons(page);
    const session = await host.ctx.kv.get("pending_oauth");
    assert.equal(controls.cancel_oauth.value, String(session.generation));
    assert.equal(controls.poll_oauth_device.value, String(session.generation));
    const stale = await admin(host.route({ type: "block_action", action_id: "cancel_oauth" }), host.ctx);
    assert.equal(stale.toast.type, "error");
    assert.deepEqual(await host.ctx.kv.get("pending_oauth"), session);
    await admin(host.route(controls.cancel_oauth), host.ctx);
    assert.equal(await host.ctx.kv.get("pending_oauth"), null);
  }
});

test("buttons on an old page cannot cancel or poll a replacement sign-in", async () => {
  for (const action of ["poll_oauth_device", "cancel_oauth"]) {
    let calls = 0;
    const original = {
      providerId: "xai", flow: "device_code", deviceCode: "old", userCode: "OLD",
      verificationUri: "https://example.test", generation: 8,
    };
    const host = connectedHost({}, {
      initialKv: { pending_oauth: original },
      httpFetch: async () => { calls++; return Response.json({ error: "authorization_pending" }, { status: 400 }); },
    });
    const shown = await admin(host.route({ type: "page_load" }), host.ctx);
    const button = oauthButtons(shown)[action];
    assert.ok(button);
    const newer = { ...original, deviceCode: "new", userCode: "NEW", generation: 9 };
    await host.ctx.kv.set("pending_oauth", newer);
    const stale = await admin(host.route(button), host.ctx);
    assert.equal(calls, 0);
    assert.deepEqual(await host.ctx.kv.get("pending_oauth"), newer);
    assert.equal(stale.toast.type, "error");
    const latest = oauthButtons(stale)[action];
    assert.notEqual(latest.value, button.value);
    await admin(host.route(latest), host.ctx);
    assert.equal(calls, action === "poll_oauth_device" ? 1 : 0);
    assert.equal((await host.ctx.kv.get("pending_oauth")) === null, action === "cancel_oauth");
  }
});

test("does not cancel a newer OAuth session when an older cancel finishes late", async () => {
  const session = {
    providerId: "xai",
    flow: "device_code",
    userCode: "OLD-CODE",
    verificationUri: "https://auth.x.ai/device",
    deviceCode: "old-device",
    intervalSeconds: 5,
    createdAt: "2026-01-01T00:00:00.000Z",
    generation: 1,
  };
  const { ctx, route } = connectedHost({}, { initialKv: { pending_oauth: session } });
  let releaseDelete;
  const gate = new Promise(resolve => {
    releaseDelete = resolve;
  });
  let attempts = 0;
  const originalDelete = ctx.kv.delete.bind(ctx.kv);
  const originalCompareAndDelete = ctx.kv.compareAndDelete.bind(ctx.kv);
  const pause = async name => {
    if (name !== "pending_oauth") return;
    attempts += 1;
    if (attempts === 1) await gate;
  };
  ctx.kv.delete = async name => {
    await pause(name);
    return originalDelete(name);
  };
  ctx.kv.compareAndDelete = async (name, revision) => {
    await pause(name);
    return originalCompareAndDelete(name, revision);
  };
  const cancel = admin(route({ type: "block_action", action_id: "cancel_oauth", value: "1" }), ctx);
  await waitUntil(() => attempts === 1);
  await ctx.kv.set("pending_oauth", { ...session, deviceCode: "new-device", generation: 2 });
  releaseDelete();
  await cancel;
  assert.equal((await ctx.kv.get("pending_oauth"))?.deviceCode, "new-device");
});

test("an administrator can reconnect the new plugin to the existing Worker and reload", async () => {
  const { ctx, route, stored } = createHost();
  const workerUrl = "https://original-worker.example.test";
  const model = "openai-codex/gpt-6.1-sol:high";
  const initial = await admin(route({ type: "page_load" }), ctx);
  assert.ok(initial.blocks.some(block => block.type === "columns" &&
    block.columns.flat().some(item => item.block_id === "pi-connect-form")));
  assert.equal(stored.size, 0);

  const saved = await admin(route({
    type: "form_submit",
    action_id: "save_connection",
    values: { workerUrl, model, authorityMode: "read_only", enabledCollections: ["pages"] },
  }), ctx);
  assert.equal(saved.toast?.type, "success");
  const record = JSON.parse(stored.get("connection").value);
  const { workerBinding, ...settings } = record;
  assert.ok(workerBinding);
  assert.deepEqual(settings, {
    workerUrl, model, workerToken: "default", authorityMode: "read_only", enabledCollections: ["pages"],
  });
  const next = createHost({ initialConnection: record });
  const reloaded = await admin(next.route({ type: "page_load" }), next.ctx);
  validateBlockResponse(reloaded);
  assert.ok(JSON.stringify(reloaded.blocks).includes(workerUrl));
  assert.ok(!JSON.stringify(reloaded.blocks).includes("pi-connect-form"));
});

const ask = (host, prompt) =>
  admin(host.route({ type: "form_submit", action_id: "ask_agent", values: { prompt } }), host.ctx);
const saveKey = (host, apiKey) =>
  admin(host.route({
    type: "form_submit", action_id: "save_subscription_key",
    values: { providerId: "anthropic", apiKey },
  }), host.ctx);
const testSubscription = {
  providerId: "anthropic", authType: "api_key", apiKey: "sample", label: "Example", connectedAt: "2026-01-01",
};

function meterPrompt(host) {
  const calls = [];
  for (const area of ["schema", "settings", "kv", "http"]) {
    for (const [name, handler] of Object.entries(host.ctx[area])) {
      host.ctx[area][name] = async (...args) => {
        calls.push(`${area}.${name}`);
        if (calls.length > 30) throw new Error("Cloudflare subrequest limit exceeded");
        return handler(...args);
      };
    }
  }
  return calls;
}

test("prompts fit the EmDash 1.8 Cloudflare budget even with refresh and settings retries", async () => {
  for (const [expired, conflicts] of [[false, 0], [true, 0], [true, 4]]) {
    let sends = 0;
    let refreshes = 0;
    const subscriptionAuth = expired
      ? { providerId: "anthropic", authType: "oauth", access: "old", refresh: "sample", expires: 1, generation: 1 }
      : testSubscription;
    const host = connectedHost({ subscriptionAuth }, {
      httpFetch: async url => {
        if (url.endsWith("/auth/store")) return Response.json({ ok: true });
        if (url.endsWith("/oauth/token")) {
          refreshes++;
          return Response.json({ access_token: "current", expires_in: 3600 });
        }
        sends++;
        return Response.json({ content: [{ text: "Reply" }] });
      },
    });
    let remaining = conflicts;
    const write = host.ctx.settings.compareAndSet;
    host.ctx.settings.compareAndSet = async (...args) => {
      if (remaining === 0) return write(...args);
      remaining--;
      return { applied: false };
    };
    const calls = meterPrompt(host);
    const result = await ask(host, "Check the draft");
    assert.ok(calls.length <= 30, calls.join(", "));
    assert.equal(result.toast.type, "success");
    assert.equal(host.kv.get("active_turn").value.status, "completed");
    assert.equal(remaining, 0);
    assert.equal(refreshes, Number(expired));
    assert.equal(sends, 1);
  }
});

test("Codex reserves a reply save across refresh conflicts and model fallbacks", async () => {
  for (const [claimConflicts, saveConflicts, expectedSends] of [[0, 0, 4], [1, 0, 3], [0, 4, 1], [4, 4, 0]]) {
    const conflicts = [claimConflicts, saveConflicts];
    let sends = 0;
    const host = connectedHost({
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: { providerId: "openai-codex", authType: "oauth", access: "old", refresh: "sample", expires: 1 },
    }, { httpFetch: async url => {
      if (url.endsWith("/auth/store")) return Response.json({ ok: true });
      if (url.endsWith("/oauth/token")) return Response.json({ access_token: "current", expires_in: 3600 });
      if (++sends === 4) return new Response('data: {"type":"response.output_text.delta","delta":"Done"}\n\ndata: [DONE]');
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    } });
    const write = host.ctx.settings.compareAndSet;
    host.ctx.settings.compareAndSet = async (...args) => {
      if (conflicts[0] > 0) {
        conflicts[0]--;
        return { applied: false };
      }
      conflicts.shift();
      return write(...args);
    };
    const calls = meterPrompt(host);
    const result = await ask(host, "Try supported models");
    assert.ok(calls.length <= 30, calls.join(", "));
    assert.equal(sends, expectedSends);
    assert.equal(host.kv.get("active_turn")?.value.status, sends === 4 ? "completed" : sends ? "failed" : undefined);
    if (!sends) assert.match(result.toast.message, /not sent/);
  }
});

test("a delayed task reservation cannot send after the task or settings changed", async () => {
  for (const change of ["task", "settings"]) {
    let calls = 0;
    const host = connectedHost({ subscriptionAuth: testSubscription }, {
      httpFetch: async () => { calls++; return Response.json({}); },
    });
    const reserve = host.ctx.kv.compareAndSet;
    const replacement = { turnId: "later", prompt: "New task", status: "running", lastUpdate: "New" };
    host.ctx.kv.compareAndSet = async (...args) => {
      const result = await reserve(...args);
      if (args[0] === "active_turn" && args[2].deadlineAt) {
        if (change === "task") await host.ctx.kv.set("active_turn", replacement);
        else await host.ctx.settings.delete("connection");
      }
      return result;
    };
    const result = await ask(host, "Never send");
    assert.equal(calls, 0);
    assert.equal(result.toast.type, "error");
    const task = await host.ctx.kv.get("active_turn");
    if (change === "task") assert.deepEqual(task, replacement);
    else {
      assert.equal(task.deadlineAt, undefined);
      assert.match(task.lastUpdate, /not sent/);
    }
  }
});

test("an interrupted provider response remains unconfirmed across reloads without another dispatch", async () => {
  for (const [model, response] of [
    ["anthropic/claude-opus-4.6:high", () => { throw new Error("provider timeout"); }],
    ["anthropic/claude-opus-4.6:high", () => Response.json({}, { status: 504 })],
    ["xai/grok-4.7:high", () => Response.json({}, { status: 408 })],
    ["openai-codex/gpt-6.1-sol:high", () => new Response("")],
    ["openai-codex/gpt-6.1-sol:high", () => new Response('data: {"type":"response.output_text.delta","delta":"partial"}')],
  ]) {
    let calls = 0;
    const host = connectedHost({ model, subscriptionAuth: { ...testSubscription, providerId: model.split("/")[0] } }, {
      httpFetch: async () => { calls++; return response(); },
    });
    const result = await ask(host, "Check my draft");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    assert.equal((await host.ctx.kv.get("active_turn")).status, "unconfirmed");
    assert.notEqual(result.toast.type, "success");
    for (const page of [result, reload]) {
      assert.match(JSON.stringify(page.blocks), /outcome unconfirmed/i);
      assert.doesNotMatch(JSON.stringify(page.blocks), /Model Response|Waiting for a response/);
    }
    assert.equal(calls, 1);
  }
});

test("confirmed replies and explicit refusals stay distinct from uncertain delivery", async () => {
  const stream = [
    'data: {"type":"response.output_text.delta","delta":"Hello"}',
    'data: {"type":"response.completed","response":{"status":"completed"}}',
  ].join("\n\n");
  for (const [model, response, status] of [
    ["openai-codex/gpt-6.1-sol:high", new Response(stream), "completed"],
    ["xai/grok-4.7:high", Response.json({ choices: [{ message: { content: "Hello" } }] }), "completed"],
    ["anthropic/claude-opus-4.6:high", Response.json({}, { status: 401 }), "failed"],
  ]) {
    const host = connectedHost({ model, subscriptionAuth: { ...testSubscription, providerId: model.split("/")[0] } }, {
      httpFetch: async () => response,
    });
    const result = await ask(host, "Check status");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    assert.equal((await host.ctx.kv.get("active_turn")).status, status);
    assert.equal(result.toast.type === "success", status === "completed");
    assert.doesNotMatch(JSON.stringify(reload.blocks), /outcome unconfirmed/i);
    assert.match(JSON.stringify(reload.blocks), status === "completed" ? /Hello/ : /HTTP 401/);
  }
});

test("provider rejections keep safe recovery guidance on reload without echoing the response", async () => {
  for (const [code, detail, recovery] of [
    [400, "Your credit balance is too low", /credit balance.*billing/i],
    [400, "invalid_request_error", /invalid request.*check/i],
    [401, "authentication_error", /authentication.*sign in/i],
    [403, "permission_error", /permission.*access/i],
    [429, "rate_limit_error", /rate limit.*wait/i],
    [400, "context_length_exceeded", /too long.*shorten/i],
  ]) {
    const host = connectedHost({ subscriptionAuth: testSubscription }, {
      httpFetch: async () => Response.json({ error: { message: detail + " private-fixture" } }, { status: code }),
    });
    const result = await ask(host, "Diagnostic");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    const saved = await host.ctx.kv.get("active_turn");
    assert.equal(saved.status, "failed");
    for (const visible of [result.toast.message, saved.lastUpdate, JSON.stringify(reload.blocks)]) {
      assert.match(visible, recovery);
      assert.doesNotMatch(visible, /private-fixture/);
    }
  }
});

test("an exhausted Codex model fallback preserves the final rejection category", async () => {
  let calls = 0;
  const host = connectedHost({
    model: "openai-codex/gpt-6.1-sol:high",
    subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
  }, {
    httpFetch: async () => {
      calls++;
      return Response.json({ error: { code: "model_not_found", message: "private-fixture" } }, { status: 404 });
    },
  });
  const result = await ask(host, "Diagnostic");
  assert.ok(calls > 1);
  assert.match(result.toast.message, /model.*unavailable.*select/i);
  const saved = await host.ctx.kv.get("active_turn");
  assert.equal(saved.status, "failed");
  assert.match(saved.lastUpdate, /HTTP 404/);
  assert.doesNotMatch(JSON.stringify(saved), /private-fixture/);
});

test("Codex saves completed refusals once and requires a terminal event", async () => {
  for (const end of ["content", "both", "delta", "interrupted"]) {
    const output = [{ content: [{ type: "refusal", refusal: "Cannot answer" }] }];
    const events = end === "content" ? [] : [{ type: "response.refusal.delta", delta: "Cannot answer" }];
    if (end !== "interrupted") {
      events.push({ type: "response.completed", response: { model: "resolved-model", output: end === "delta" ? [] : output } });
    }
    const host = connectedHost({
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
    }, { httpFetch: async () => new Response(events.map(e => "data: " + JSON.stringify(e)).join("\n")) });
    await ask(host, "Diagnostic");
    const saved = await host.ctx.kv.get("active_turn");
    assert.equal(saved.status, end === "interrupted" ? "unconfirmed" : "completed");
    if (end !== "interrupted") {
      assert.equal(saved.lastUpdate, "Cannot answer");
      assert.equal(saved.responseModel, "resolved-model");
    }
  }
});

test("a saved reply retains its responding model across a fallback and a settings change", async () => {
  let calls = 0;
  const host = connectedHost({
    model: "openai-codex/gpt-6.1-sol:high",
    subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
  }, { httpFetch: async () => ++calls === 1
    ? Response.json({ error: { code: "model_not_found" } }, { status: 404 })
    : new Response('data: {"type":"response.output_text.delta","delta":"Done"}\n\ndata: [DONE]') });
  const page = await ask(host, "Diagnostic");
  assert.match(JSON.stringify(page.blocks), /Model Response \(gpt-5\.3-codex\)/);
  const row = host.stored.get("connection");
  row.value = JSON.stringify({ ...JSON.parse(row.value), model: "xai/grok-4.7:high" });
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.match(JSON.stringify(reload.blocks), /Model Response \(gpt-5\.3-codex\)/);
  const legacy = await host.ctx.kv.get("active_turn");
  delete legacy.responseModel;
  await host.ctx.kv.set("active_turn", legacy);
  const oldPage = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.match(JSON.stringify(oldPage.blocks), /Model Response"/);
});

test("Codex fallback must still own the task and cannot retry a billing refusal", async () => {
  for (const reason of ["billing", "cleared", "disconnected"]) {
    let calls = 0;
    const host = connectedHost({
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
    }, { httpFetch: async () => {
      calls++;
      if (reason === "billing") return Response.json({ error: { code: "billing_error" } }, { status: 400 });
      if (reason === "cleared") await host.ctx.kv.delete("active_turn");
      else await host.ctx.settings.delete("connection");
      return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    } });
    await ask(host, "Diagnostic");
    assert.equal(calls, 1, reason);
  }
});

test("Codex fallback recognizes unsupported-model detail without retrying other request errors", async () => {
  for (const supportedFallback of [true, false]) {
    const models = [];
    const host = connectedHost({
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
    }, { httpFetch: async (_, init) => {
      models.push(JSON.parse(init.body).model);
      if (models.length === 1) {
        const detail = supportedFallback
          ? "The fixture model is not supported with a ChatGPT account."
          : "The request parameter was invalid.";
        return Response.json({ detail }, { status: 400 });
      }
      return new Response('data: {"type":"response.output_text.delta","delta":"Done"}\n\ndata: [DONE]');
    } });
    const result = await ask(host, "Diagnostic");
    assert.equal(models.length, supportedFallback ? 2 : 1);
    assert.equal(result.toast.type === "success", supportedFallback);
    assert.doesNotMatch(JSON.stringify(result), /fixture model/);
  }
});

test("Codex token-limited text survives reload without replay or duplicate text", async () => {
  for (const hasDeltas of [true, false]) {
    let calls = 0;
    const host = connectedHost({
      model: "openai-codex/gpt-6.1-sol:high",
      subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
    }, { httpFetch: async () => {
      calls++;
      const lines = hasDeltas ? ['data: {"type":"response.output_text.delta","delta":"Partial draft"}'] : [];
      lines.push('data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"output":[{"content":[{"type":"output_text","text":"Partial draft"}]}]}}');
      return new Response(lines.join("\n\n"));
    } });
    const result = await ask(host, "Draft");
    const saved = await host.ctx.kv.get("active_turn");
    assert.equal(saved.status, "truncated");
    assert.equal(saved.lastUpdate, "Partial draft");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    for (const page of [result, reload]) {
      assert.match(JSON.stringify(page.blocks), /truncated/i);
      assert.match(JSON.stringify(page.blocks), /Partial draft/);
    }
    assert.equal(calls, 1);
  }
});

test("a terminal Codex stream refusal preserves billing guidance without replay or raw error text", async () => {
  let calls = 0;
  const host = connectedHost({
    model: "openai-codex/gpt-6.1-sol:high",
    subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
  }, { httpFetch: async () => {
    calls++;
    return new Response('data: {"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"private-fixture"}}}');
  } });
  const page = await ask(host, "Diagnostic");
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.equal((await host.ctx.kv.get("active_turn")).status, "failed");
  for (const visible of [page.toast.message, JSON.stringify(reload.blocks)]) {
    assert.match(visible, /billing/i);
    assert.doesNotMatch(visible, /unconfirmed|private-fixture|HTTP 200/i);
  }
  assert.equal(calls, 1);
});

test("Claude output at the token limit keeps its text and truncation warning across reload", async () => {
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => Response.json({ stop_reason: "max_tokens", content: [{ text: "Partial draft" }] }),
  });
  const page = await ask(host, "Diagnostic");
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.notEqual(page.toast.type, "success");
  assert.equal((await host.ctx.kv.get("active_turn")).status, "truncated");
  for (const result of [page, reload]) {
    assert.match(JSON.stringify(result.blocks), /truncated/i);
    assert.match(JSON.stringify(result.blocks), /Partial draft/);
  }
});

test("a confirmed Codex limit with no visible output gives a recovery action", async () => {
  const host = connectedHost({
    model: "openai-codex/gpt-6.1-sol:high",
    subscriptionAuth: { ...testSubscription, providerId: "openai-codex" },
  }, { httpFetch: async () => new Response('data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"output":[]}}') });
  await ask(host, "Long analysis");
  const task = await host.ctx.kv.get("active_turn");
  assert.equal(task.status, "failed");
  assert.match(task.lastUpdate, /output limit.*shorter/i);
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.doesNotMatch(JSON.stringify(reload), /outcome unconfirmed/i);
  assert.match(JSON.stringify(reload.blocks), /output limit/i);
});

test("replies at the Block Kit string limit are shown in full", async () => {
  for (const text of ["A".repeat(62_000), "🌿".repeat(16_384)]) {
    const host = connectedHost({ subscriptionAuth: testSubscription }, {
      httpFetch: async () => Response.json({ content: [{ text }] }),
    });
    for (const page of [await ask(host, "Draft"), await admin(host.route({ type: "page_load" }), host.ctx)]) {
      assert.equal(validateBlockResponse(page).valid, true);
      assert.ok(JSON.stringify(page.blocks).includes(text));
      assert.doesNotMatch(JSON.stringify(page.blocks), /preview shortened/i);
    }
  }
});

test("oversized replies can be read to the end without sending another prompt", async () => {
  const text = "a".repeat(65535) + "🌿".repeat(17_000) + "End of reply";
  let sends = 0;
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => { sends++; return Response.json({ content: [{ text }] }); },
  });
  let page = await ask(host, "Draft");
  let read = "";
  let more;
  for (let i = 0; i < 4; i++) {
    assert.equal(validateBlockResponse(page).valid, true);
    const task = page.blocks.find(b => b.type === "tab").panels[0].blocks.find(b => b.type === "columns").columns[1];
    read += task.find(b => b.title?.startsWith("Model Response")).description;
    const next = task.flatMap(b => b.elements ?? []).find(b => b.label === "Read more");
    if (!next) break;
    more = { type: "block_action", action_id: next.action_id, value: next.value };
    page = await admin(host.route(more), host.ctx);
  }
  assert.ok(read === text);
  assert.equal(sends, 1);
  await host.ctx.kv.delete("active_turn");
  assert.equal((await admin(host.route(more), host.ctx)).toast.type, "error");
});

test("an oversized reply keeps the workspace and clear control usable after reload", async () => {
  for (const text of ["A".repeat(70_000), "🌿".repeat(20_000)]) {
    const host = connectedHost({ subscriptionAuth: testSubscription }, {
      httpFetch: async () => Response.json({ content: [{ text }] }),
    });
    const result = await ask(host, "Large draft");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    assert.equal((await host.ctx.kv.get("active_turn")).lastUpdate, text);
    for (const page of [result, reload]) {
      const checked = validateBlockResponse(page);
      assert.equal(checked.valid, true, JSON.stringify(checked.errors));
      assert.match(JSON.stringify(page.blocks), /preview shortened/i);
      assert.match(JSON.stringify(page.blocks), /Clear task/);
      assert.match(JSON.stringify(page.blocks), /Approval Queue/);
    }
  }
});

test("xAI length stops retain the partial reply and its warning on reload", async () => {
  const host = connectedHost({
    model: "xai/grok-4.7:high", subscriptionAuth: { ...testSubscription, providerId: "xai" },
  }, {
    httpFetch: async () => Response.json({ choices: [{ finish_reason: "length", message: { content: "Clipped" } }] }),
  });
  const result = await ask(host, "Draft");
  assert.notEqual(result.toast.type, "success");
  assert.equal((await host.ctx.kv.get("active_turn")).status, "truncated");
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.match(JSON.stringify(reload.blocks), /truncated/i);
  assert.match(JSON.stringify(reload.blocks), /Clipped/);
});

test("a prompt past its deadline warns on reload without retrying or losing a late reply", async () => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let calls = 0;
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => { calls++; started.resolve(); return reply.promise; },
  });
  const prompt = ask(host, "Check my draft");
  await started.promise;
  const turn = await host.ctx.kv.get("active_turn");
  const reload = async () => JSON.stringify((await admin(host.route({ type: "page_load" }), host.ctx)).blocks);
  assert.match(await reload(), /Waiting for a response/);
  await host.ctx.kv.set("active_turn", { ...turn, deadlineAt: Date.now() - 1 });
  const interrupted = await reload();
  reply.resolve(Response.json({ content: [{ text: "Late answer" }] }));
  await prompt;
  assert.ok(Number.isSafeInteger(turn.deadlineAt));
  assert.match(interrupted, /outcome unconfirmed/i);
  assert.doesNotMatch(interrupted, /Waiting for a response/);
  assert.match(interrupted, /Clear task/);
  assert.match(await reload(), /Late answer/);
  assert.doesNotMatch(await reload(), /outcome unconfirmed/i);
  assert.equal(calls, 1);
});

test("a new prompt owns the task even when the preceding response arrives first", async () => {
  const replies = [];
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => {
      const gate = Promise.withResolvers();
      replies.push(gate);
      return gate.promise;
    },
  });
  const first = ask(host, "First");
  await waitUntil(() => replies.length === 1);
  const second = ask(host, "Second");
  await waitUntil(() => replies.length === 2);
  replies[0].resolve(Response.json({ content: [{ text: "first reply" }] }));
  const late = await first;
  replies[1].resolve(Response.json({ content: [{ text: "second reply" }] }));
  const latest = await second;
  assert.notEqual(late.toast?.type, "success");
  assert.match(JSON.stringify(late.blocks), /first reply/);
  assert.doesNotMatch(JSON.stringify(latest.blocks), /first reply/);
  assert.equal(latest.toast?.type, "success");
  assert.equal((await host.ctx.kv.get("active_turn")).prompt, "Second");
  const third = ask(host, "Third");
  await waitUntil(() => replies.length === 3);
  replies[2].resolve(Response.json({ content: [{ text: "third reply" }] }));
  assert.equal((await third).toast?.type, "success");
  assert.equal((await host.ctx.kv.get("active_turn")).prompt, "Third");
});

test("failed writes never confirm a prompt, steer, or clear", async () => {
  const prior = { turnId: "kept", prompt: "Original", status: "running", lastUpdate: "Waiting" };
  let calls = 0;
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    initialKv: { active_turn: prior }, httpFetch: async () => { calls++; return Response.json({}); },
  });
  const { ctx, route } = host;
  ctx.kv.compareAndSet = ctx.kv.compareAndDelete = async () => ({ applied: false });
  for (const result of [
    await ask(host, "Do something"),
    await admin(route({ type: "form_submit", action_id: "steer_agent_kept", values: { steerMessage: "Change" } }), ctx),
    await admin(route({ type: "block_action", action_id: "check_status", value: "kept" }), ctx),
  ]) {
    assert.equal(result.toast?.type, "error");
    assert.doesNotMatch(JSON.stringify(result), /Completed task|Sent mid-task/);
    assert.deepEqual(await ctx.kv.get("active_turn"), prior);
  }
  assert.equal(calls, 0);
});

test("failed generation allocation leaves the existing credential replaceable", async () => {
  const previous = { ...testSubscription, generation: 1700000000000 };
  const host = connectedHost({ subscriptionAuth: previous });
  const set = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async () => ({ applied: false });
  assert.equal((await saveKey(host, "withheld")).toast?.type, "error");
  const auth = async () => JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth;
  assert.deepEqual(await auth(), previous);
  host.ctx.kv.compareAndSet = set;
  assert.equal((await saveKey(host, "new")).toast?.type, "success");
  assert.equal((await auth()).generation, previous.generation + 1);
});

test("only a matching Worker acknowledgement confirms a credential copy", async () => {
  const ack = { ok: true, providerId: "anthropic", authType: "api_key" };
  for (const [reply, expected] of [
    [new Response("<html>Fallback</html>"), false],
    [new Response(null, { status: 204 }), false],
    [Response.json({ ok: true }), false],
    [Response.json({ ...ack, ok: false }), false],
    [Response.json({ ...ack, providerId: "other" }), false],
    [Response.json({ ...ack, authType: "oauth" }), false],
    [Response.json(ack, { status: 500 }), false],
    [Response.json(ack), true],
  ]) {
    const host = connectedHost({}, { httpFetch: async () => reply });
    const page = await saveKey(host, "sample");
    assert.match(page.toast.message, expected ? /and synced/ : /sync was not confirmed/i);
    assert.equal(JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth.apiKey, "sample");
  }
});

test("Worker sync requests reject redirects and keep the local save if the endpoint refuses", async () => {
  const modes = [];
  const host = connectedHost({}, {
    httpFetch: async (_, init) => {
      modes.push(init.redirect);
      throw new TypeError("Redirect refused");
    },
  });
  const page = await saveKey(host, "sample");
  assert.deepEqual(modes, ["error"]);
  assert.match(page.toast.message, /saved.*locally/i);
  assert.equal(JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth.apiKey, "sample");
});

test("a delayed settings response only sends the current credential to the Worker", async () => {
  const copies = [];
  const host = connectedHost({}, {
    httpFetch: async (_, init) => { copies.push(JSON.parse(init.body)); return Response.json({ ok: true }); },
  });
  const saved = Promise.withResolvers();
  const release = Promise.withResolvers();
  const set = host.ctx.settings.compareAndSet;
  host.ctx.settings.compareAndSet = async (...args) => {
    const result = await set(...args);
    if (JSON.parse(args[2]).subscriptionAuth.apiKey === "first") {
      saved.resolve();
      await release.promise;
    }
    return result;
  };
  const first = saveKey(host, "first");
  await saved.promise;
  await saveKey(host, "second");
  release.resolve();
  const stale = await first;
  assert.equal(stale.toast.type, "error");
  assert.deepEqual(copies.map(entry => entry.credential.key), ["second"]);
  const stored = JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth;
  assert.equal(stored.writtenAt, copies[0].writtenAt);
});

test("copies already in flight retain their commit order when the Worker replies out of order", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const copies = [];
  const baseline = Date.now() + 10_000;
  const host = connectedHost({ subscriptionAuth: { ...testSubscription, writtenAt: baseline } }, {
    httpFetch: async (_, init) => {
      const { writtenAt } = JSON.parse(init.body);
      if (writtenAt === baseline + 1) {
        started.resolve();
        await release.promise;
      }
      copies.push(writtenAt);
      return Response.json({ ok: true });
    },
  });
  const first = saveKey(host, "first");
  await started.promise;
  await saveKey(host, "second");
  release.resolve();
  await first;
  assert.deepEqual(copies, [baseline + 2, baseline + 1]);
  const stored = JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth;
  assert.equal(stored.writtenAt, copies[0]);
});

test("a delayed save cannot sync to a disabled, replaced or disconnected Worker", async () => {
  for (const change of ["disable", "replace", "disconnect"]) {
    const sent = [];
    const host = connectedHost({}, {
      httpFetch: async url => { sent.push(url); return Response.json({ ok: true }); },
    });
    const saved = Promise.withResolvers();
    const release = Promise.withResolvers();
    const set = host.ctx.settings.compareAndSet;
    host.ctx.settings.compareAndSet = async (...args) => {
      const result = await set(...args);
      if (JSON.parse(args[2]).subscriptionAuth) {
        saved.resolve();
        await release.promise;
      }
      return result;
    };
    const first = saveKey(host, "first");
    await saved.promise;
    const old = JSON.parse(await host.ctx.settings.get("connection"));
    await admin(host.route(change === "disconnect"
      ? { type: "block_action", action_id: "disconnect" }
      : { type: "form_submit", action_id: "save_connection", values: {
        model: old.model, workerUrl: change === "replace" ? "https://second.example.test" : old.workerUrl,
        workerToken: change === "disable" ? "" : "example",
      } }), host.ctx);
    release.resolve();
    const result = await first;
    assert.deepEqual(sent, [], change);
    assert.equal(result.toast.type, "error");
    assert.doesNotMatch(result.toast?.message ?? "", /and synced/);
  }
});

test("a stalled Worker cannot block a refreshed provider prompt", async () => {
  const stalled = Promise.withResolvers();
  let attempts = 0;
  let timer;
  const host = connectedHost({
    subscriptionAuth: { ...testSubscription, authType: "oauth", access: "old", refresh: "sample", expires: 1 },
  }, {
    httpFetch: async url => {
      if (url.endsWith("/auth/store")) {
        attempts++;
        return stalled.promise;
      }
      if (url.endsWith("/v1/oauth/token")) return Response.json({ access_token: "fresh", expires_in: 3600 });
      return Response.json({ content: [{ text: "Reply while sync is stalled" }] });
    },
  });
  try {
    const page = await Promise.race([
      ask(host, "Local prompt"),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("stalled sync blocked the prompt")), 3000); }),
    ]);
    assert.equal(attempts, 1);
    assert.equal(page.toast?.type, "success");
    assert.match(JSON.stringify(page.blocks), /Reply while sync is stalled/);
  } finally {
    clearTimeout(timer);
    stalled.resolve(Response.json({ ok: true }));
  }
});

test("legacy Meta refresh data stays in settings and is never a bearer for a model key", async () => {
  const legacy = {
    providerId: "meta", authType: "oauth", label: "Meta", connectedAt: "2026-01-01",
    access: "example-access", refresh: "example-refresh", expires: 1,
  };
  const calls = [];
  const host = connectedHost({ model: "meta/muse-wonder-1.0:high", subscriptionAuth: legacy }, {
    httpFetch: async url => { calls.push(url); return Response.json({}); },
  });
  const reply = await ask(host, "Draft");
  assert.notEqual(reply.toast?.type, "success");
  assert.deepEqual(calls, []);
  assert.deepEqual(JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth, legacy);
});

test("explicit OAuth denial and expiry override OpenAI pending status codes", async () => {
  for (const [status, error] of [[403, "access_denied"], [404, "expired_token"], [403, undefined]]) {
    const host = connectedHost({}, {
      initialKv: {
        pending_oauth: {
          providerId: "openai-codex", flow: "device_code", verificationUri: "https://example.test",
          deviceAuthId: "sample", userCode: "example",
        },
      },
      httpFetch: async () => Response.json({ error }, { status }),
    });
    const result = await admin(host.route({ type: "block_action", action_id: "poll_oauth_device", value: "0" }), host.ctx);
    assert.equal(result.toast?.type, error ? "error" : "info");
    assert.equal(Boolean(await host.ctx.kv.get("pending_oauth")), !error);
  }
});

test("long replies stay readable after supersession or a failed active-task save", async () => {
  for (const displaced of [true, false]) {
    for (const text of ["🌿".repeat(23_000), "X".repeat(300_000) + "end"]) {
      let sends = 0;
      const host = connectedHost({ subscriptionAuth: testSubscription }, {
        httpFetch: async () => {
          sends++;
          if (displaced) {
            await host.ctx.kv.set("active_turn", { turnId: "next", prompt: "Other", status: "running", lastUpdate: "Waiting" });
          } else {
            host.ctx.kv.compareAndSet = async () => ({ applied: false });
          }
          return Response.json({ content: [{ text }] });
        },
      });
      let page = await ask(host, "Original");
      const active = await host.ctx.kv.get("active_turn");
      assert.equal(active.prompt, displaced ? "Other" : "Original");
      let received = "";
      let discard;
      for (let i = 0; i < 8; i++) {
        assert.equal(validateBlockResponse(page).valid, true);
        const column = page.blocks.find(b => b.type === "tab").panels[0].blocks.find(b => b.type === "columns").columns[1];
        received += column.filter(b => b.title === "Model Response").map(b => b.description).join("");
        const buttons = column.flatMap(b => b.elements ?? []);
        assert.equal(buttons.some(b => b.action_id === "check_status"), false);
        const more = buttons.find(b => b.label === "Read more");
        discard = buttons.find(b => b.label === "Discard copy");
        if (!more) break;
        const action = { type: "block_action", action_id: more.action_id, value: more.value };
        const other = host.route(action);
        other.user.id = "u2";
        assert.equal((await admin(other, host.ctx)).toast.type, "error");
        page = await admin(host.route(action), host.ctx);
      }
      assert.ok(received === text);
      if (discard) {
        const clear = { type: "block_action", action_id: discard.action_id, value: discard.value };
        assert.equal((await admin(host.route(clear), host.ctx)).toast.type, "success");
        assert.equal((await admin(host.route(clear), host.ctx)).toast.type, "error");
      }
      assert.equal(sends, 1);
      assert.deepEqual(await host.ctx.kv.get("active_turn"), active);
    }
  }
});

test("the last fallback can still recover a displaced reply within 30 calls", async () => {
  let sends = 0;
  const host = connectedHost({
    model: "openai-codex/gpt-6.1-sol:high",
    subscriptionAuth: { providerId: "openai-codex", authType: "oauth", access: "old", refresh: "sample", expires: 1 },
  }, { httpFetch: async url => {
    if (url.endsWith("/auth/store")) return Response.json({ ok: true, providerId: "openai-codex", authType: "oauth" });
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "current", expires_in: 3600 });
    if (++sends < 4) return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
    const delta = { type: "response.output_text.delta", delta: "D".repeat(160_000) };
    return new Response("data: " + JSON.stringify(delta) + "\n\ndata: [DONE]");
  } });
  const write = host.ctx.kv.compareAndSet;
  const replace = host.ctx.kv.set;
  host.ctx.kv.compareAndSet = async (...args) => {
    const saved = await write(...args);
    if (args[2].status === "completed") await replace("active_turn", { turnId: "next", status: "running" });
    return saved;
  };
  const calls = meterPrompt(host);
  const page = await ask(host, "Original");
  assert.equal(sends, 4);
  assert.ok(calls.length <= 30);
  assert.equal(host.kv.get("active_turn").value.turnId, "next");
  assert.match(JSON.stringify(page.blocks), /Read more/);
  assert.equal(validateBlockResponse(page).valid, true);
});

test("a lost reply save reports uncertainty and never calls the provider twice", async () => {
  let calls = 0;
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => {
      calls++;
      host.ctx.kv.compareAndSet = async () => ({ applied: false });
      return Response.json({ content: [{ text: "One reply" }] });
    },
  });
  const result = await ask(host, "Test reply");
  assert.equal(result.toast?.type, "error");
  assert.match(JSON.stringify(result.blocks), /One reply/);
  assert.equal(calls, 1);
  assert.notEqual((await host.ctx.kv.get("active_turn")).status, "completed");
});

test("an expired refresh claim cannot overwrite the new owner's result using the same refresh value", async () => {
  const started = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const host = connectedHost({
    subscriptionAuth: {
      ...testSubscription, authType: "oauth", access: "expired", refresh: "same", expires: 1,
    },
  }, {
    httpFetch: async () => {
      started.resolve();
      await resumed.promise;
      return Response.json({ access_token: "late", refresh_token: "same", expires_in: 3600 });
    },
  });
  const request = ask(host, "First");
  await started.promise;
  const { settings } = host.ctx;
  const row = await settings.getVersioned("connection");
  const replacement = JSON.parse(row.value);
  delete replacement.subscriptionAuth.refreshClaim;
  replacement.subscriptionAuth.access = "current";
  replacement.subscriptionAuth.expires = Date.now() + 3600000;
  await settings.compareAndSet("connection", row.revision, JSON.stringify(replacement));
  resumed.resolve();
  assert.notEqual((await request).toast?.type, "success");
  assert.deepEqual(JSON.parse(await settings.get("connection")), replacement);
});

test("ambiguous legacy IDs cannot approve a different proposal or record a second decision", async () => {
  // The original generator used the millisecond clock. Two editors could
  // submit different proposals with the same ID.
  const first = sampleProposal("prop_pi_1", { summary: "First" });
  const second = sampleProposal("prop_pi_1", { summary: "Second" });
  const reviewed = {
    decision: "rejected", proposal: first, reviewerId: "u2", decidedAt: first.createdAt,
  };
  for (const value of [
    [first, second],
    { version: 1, pending: [second], decisions: [reviewed] },
  ]) {
    const host = connectedHost({}, { initialKv: { pending_proposals: value } });
    const result = await review(host, "approve", second.proposalId);
    assert.equal(result.toast.type, "error");
    assert.deepEqual(await host.ctx.kv.get("pending_proposals"), value);
    assert.doesNotMatch(JSON.stringify(approvalPanel(result)), /approve_proposal/);
  }
});

test("a replacement Worker starts without the previous subscription", async () => {
  const host = connectedHost({ subscriptionAuth: testSubscription });
  const result = await admin(host.route({
    type: "form_submit", action_id: "save_connection",
    values: {
      workerUrl: "https://replacement.example.test",
      model: "anthropic/claude-opus-4.6:high", enabledCollections: ["pages"],
    },
  }), host.ctx);
  assert.equal(result.toast?.type, "success");
  const saved = JSON.parse(await host.ctx.settings.get("connection"));
  assert.equal(saved.workerUrl, "https://replacement.example.test");
  assert.equal(saved.subscriptionAuth, undefined);
});

test("an unconfigured Worker receives no credential copy", async () => {
  let calls = 0;
  const host = connectedHost({ workerToken: "default" }, {
    httpFetch: async () => { calls++; return Response.json({ ok: true }); },
  });
  const result = await saveKey(host, "example");
  assert.equal(calls, 0);
  assert.match(result.toast.message, /locally/);
});

function taskActions(page) {
  const panels = page.blocks.find(block => block.type === "tab").panels;
  const task = panels[0].blocks.find(block => block.type === "columns").columns[1];
  const form = task.find(block => block.block_id === "pi-steer-form");
  const clear = task.find(block => block.type === "actions").elements.find(item => item.action_id === "check_status");
  return {
    note: { type: "form_submit", action_id: form.submit.action_id, values: { steerMessage: "Keep me" } },
    clear: { type: "block_action", action_id: clear.action_id, value: clear.value },
  };
}

test("old task buttons cannot change the task a second browser opened", async () => {
  const host = connectedHost();
  const actions = taskActions(await ask(host, "Old"));
  await ask(host, "Current");
  const current = await host.ctx.kv.get("active_turn");
  for (const action of [actions.note, actions.clear]) {
    const response = await admin(host.route(action), host.ctx);
    assert.equal(response.toast?.type, "error");
    assert.deepEqual(await host.ctx.kv.get("active_turn"), current);
  }
});

test("a note entered during a model call survives alongside the response", async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => { started.resolve(); return gate.promise; },
  });
  const request = ask(host, "Draft");
  await started.promise;
  const page = await admin(host.route({ type: "page_load" }), host.ctx);
  const noted = await admin(host.route(taskActions(page).note), host.ctx);
  assert.equal(noted.toast?.type, "info");
  gate.resolve(Response.json({ content: [{ text: "Model reply" }] }));
  const response = await request;
  assert.equal(response.toast?.type, "success");
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  validateBlockResponse(reload);
  assert.match(JSON.stringify(reload.blocks), /Keep me/);
  assert.match(JSON.stringify(reload.blocks), /Model reply/);
});

test("OAuth completion and cancellation cannot both win the pending revision", async () => {
  for (const cancelFirst of [false, true]) {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    let syncs = 0;
    const host = connectedHost({}, {
      initialKv: { pending_oauth: {
        providerId: "xai", flow: "device_code", deviceCode: "sample", userCode: "TEST",
        verificationUri: "https://example.test", generation: 7,
      } },
      httpFetch: async url => {
        if (url.endsWith("/auth/store")) { syncs++; return Response.json({}); }
        if (cancelFirst) { started.resolve(); await gate.promise; }
        return Response.json({ access_token: "sample", expires_in: 3600 });
      },
    });
    const set = host.ctx.settings.compareAndSet;
    host.ctx.settings.compareAndSet = async (...args) => {
      if (!cancelFirst) { started.resolve(); await gate.promise; }
      return set(...args);
    };
    const action = action_id => admin(host.route({ type: "block_action", action_id, value: "7" }), host.ctx);
    const completing = action("poll_oauth_device");
    await started.promise;
    const cancel = await action("cancel_oauth");
    gate.resolve();
    const result = await completing;
    assert.equal(/Cancelled pending/.test(cancel.toast.message), cancelFirst);
    assert.equal(result.toast.type === "success", !cancelFirst);
    assert.equal(Boolean(JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth), !cancelFirst);
    assert.equal(syncs, cancelFirst ? 0 : 1);
  }
});

test("a legacy sign-in can finish only before the first versioned credential is saved", async () => {
  for (const replace of [true, false]) {
    const exchange = Promise.withResolvers();
    const started = Promise.withResolvers();
    const host = connectedHost({ workerToken: "default" }, {
      initialKv: { pending_oauth: {
        providerId: "xai", flow: "device_code", deviceCode: "legacy",
        verificationUri: "https://example.test", userCode: "sample",
      } },
      httpFetch: async () => { started.resolve(); return exchange.promise; },
    });
    const poll = admin(host.route({ type: "block_action", action_id: "poll_oauth_device", value: "0" }), host.ctx);
    await started.promise;
    if (replace) await saveKey(host, "newer");
    exchange.resolve(Response.json({ access_token: "older", expires_in: 3600 }));
    const result = await poll;
    const auth = JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth;
    if (replace) {
      assert.equal(auth.apiKey, "newer");
      assert.equal(auth.access, undefined);
      assert.equal(result.toast.type, "error");
    } else {
      assert.equal(auth.access, "older");
      assert.equal(result.toast.type, "success");
    }
  }
});

test("late device codes cannot displace a newer sign-in or reappear after setup changes", async () => {
  for (const action of ["start_oauth_xai", "start_oauth_muse", "start_oauth_openai"]) {
    for (const change of ["same", "token", "token-only", "cancel-newer"]) {
      const started = Promise.withResolvers();
      const response = Promise.withResolvers();
      const host = connectedHost({}, {
        httpFetch: async () => { started.resolve(); return response.promise; },
      });
      const block = action_id => admin(host.route({ type: "block_action", action_id }), host.ctx);
      const old = block(action);
      await started.promise;
      if (change.startsWith("token")) {
        const settings = JSON.parse(await host.ctx.settings.get("connection"));
        await admin(host.route({ type: "form_submit", action_id: "save_connection",
          values: { ...settings, workerToken: "changed" } }), host.ctx);
      }
      if (change !== "token-only") {
        const next = await block("start_oauth_anthropic");
        assert.equal((await host.ctx.kv.get("pending_oauth")).providerId, "anthropic");
        if (change === "cancel-newer") {
          await admin(host.route(oauthButtons(next).cancel_oauth), host.ctx);
          assert.equal(await host.ctx.kv.get("pending_oauth"), null);
        }
      }
      const before = await host.ctx.kv.get("pending_oauth");
      response.resolve(Response.json({ device_code: "old", device_auth_id: "old", user_code: "old" }));
      const late = await old;
      assert.deepEqual(await host.ctx.kv.get("pending_oauth"), before, action + " " + change);
      assert.equal(late.toast.type, "error");
    }
  }
});

test("a key supersedes a pending session even if the old generation counter is missing", async () => {
  let calls = 0;
  const host = connectedHost({ workerToken: "default" }, {
    initialKv: { pending_oauth: {
      providerId: "xai", flow: "device_code", deviceCode: "previous", generation: 12,
      verificationUri: "https://example.test",
    } },
    httpFetch: async () => { calls++; return Response.json({ access_token: "old" }); },
  });
  await saveKey(host, "current");
  await admin(host.route({ type: "block_action", action_id: "poll_oauth_device", value: "12" }), host.ctx);
  const auth = JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth;
  assert.equal(auth.generation, 13);
  assert.equal(auth.apiKey, "current");
  assert.equal(calls, 0);
});

test("a failed attempt reservation stops before the provider is contacted", async () => {
  let calls = 0;
  const host = connectedHost({}, { httpFetch: async () => { calls++; return Response.json({}); } });
  host.ctx.kv.compareAndSet = async () => ({ applied: false });
  const page = await admin(host.route({ type: "block_action", action_id: "start_oauth_xai" }), host.ctx);
  assert.equal(page.toast.type, "error");
  assert.equal(calls, 0);
  assert.equal(await host.ctx.kv.get("pending_oauth"), null);
});

test("a pending sign-in cannot follow a changed Worker token or a replacement URL", async () => {
  const initial = {
    workerUrl: "https://one.example.test", workerToken: "first",
    model: "anthropic/claude-opus-4.6:high", enabledCollections: ["pages"],
  };
  for (const change of [{ workerToken: "second" }, { workerUrl: "https://two.example.test" }]) {
    const calls = [];
    const host = createHost({
      httpFetch: async url => { calls.push(url); return Response.json({ access_token: "simulated" }); },
    });
    const save = values => admin(host.route({ type: "form_submit", action_id: "save_connection", values }), host.ctx);
    await save(initial);
    await admin(host.route({ type: "block_action", action_id: "start_oauth_anthropic" }), host.ctx);
    const pending = await host.ctx.kv.get("pending_oauth");
    assert.ok(pending.verifier);
    await save({ ...initial, ...change });
    // Returning to the previous settings must not revive an old sign-in.
    await save(initial);
    const result = await admin(host.route({
      type: "form_submit", action_id: "complete_anthropic_oauth",
      values: { authorizationCode: "sample#" + pending.verifier },
    }), host.ctx);
    assert.equal(result.toast?.type, "error");
    assert.deepEqual(calls, []);
    assert.equal(JSON.parse(await host.ctx.settings.get("connection")).subscriptionAuth, undefined);
  }
});

test("a legacy sign-in cannot cross setup and a fresh session works afterwards", async () => {
  const calls = [];
  const host = connectedHost({}, {
    initialKv: { pending_oauth: {
      providerId: "xai", flow: "device_code", deviceCode: "old", verificationUri: "https://example.test",
    } },
    httpFetch: async url => { calls.push(url); return Response.json({ access_token: "simulated" }); },
  });
  await admin(host.route({
    type: "form_submit", action_id: "save_connection",
    values: { workerUrl: "https://new.example.test", model: "anthropic/claude-opus-4.6:high" },
  }), host.ctx);
  const poll = await admin(host.route({ type: "block_action", action_id: "poll_oauth_device", value: "0" }), host.ctx);
  assert.equal(poll.toast?.type, "error");
  assert.deepEqual(calls, []);
  await admin(host.route({ type: "block_action", action_id: "start_oauth_anthropic" }), host.ctx);
  const session = await host.ctx.kv.get("pending_oauth");
  const response = await admin(host.route({
    type: "form_submit", action_id: "complete_anthropic_oauth",
    values: { authorizationCode: "sample#" + session.verifier },
  }), host.ctx);
  assert.equal(response.toast?.type, "success");
  assert.equal(calls.length, 1);
});

test("a completed reply can be cleared from the reloaded workspace", async () => {
  const host = connectedHost({ subscriptionAuth: testSubscription }, {
    httpFetch: async () => Response.json({ content: [{ text: "Stored reply" }] }),
  });
  await ask(host, "A question");
  const page = await admin(host.route({ type: "page_load" }), host.ctx);
  const actions = page.blocks.find(b => b.type === "tab").panels[0].blocks
    .find(b => b.type === "columns").columns[1].find(b => b.type === "actions");
  const clear = actions?.elements.find(item => item.action_id === "check_status");
  assert.ok(clear?.value);
  const result = await admin(host.route({ type: "block_action", action_id: clear.action_id, value: clear.value }), host.ctx);
  assert.equal(await host.ctx.kv.get("active_turn"), null);
  assert.doesNotMatch(JSON.stringify(result.blocks), /Stored reply/);
});
