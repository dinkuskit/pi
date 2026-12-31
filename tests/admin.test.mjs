import { createHost } from "./host.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";

const admin = plugin.routes.admin.handler;
const editorPanel = plugin.routes["editor/assistant"].handler;

test("refuses callers below Editor role with valid Block Kit", async () => {
  const { ctx, route } = createHost({ role: 10 });
  const response = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(response));
  assert.equal(response.blocks[1].type, "banner");
  assert.equal(response.blocks[1].title, "Permission denied");
});

test("renders Meet Pi first-run setup with standalone Wrangler guidance, plain-English access modes, and dynamic collection toggles", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [
      { slug: "pages", label: "Pages" },
      { slug: "case_studies", label: "Case Studies" },
    ],
  });
  const initial = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(initial));

  const serializedInitial = JSON.stringify(initial.blocks);
  assert.match(serializedInitial, /Meet Pi — your site assistant/);
  assert.match(
    serializedInitial,
    /Ask about your content, draft copy, or explore visual designs\. Nothing goes live without your approval\./,
  );
  assert.match(serializedInitial, /Setup required/);
  assert.match(serializedInitial, /Any EmDash site/);

  // Jargon and the broken Cloudflare Git Deploy wizard + lying 3-step table must not appear.
  assert.doesNotMatch(
    serializedInitial,
    /Awaiting Worker|Pi Durable \+ SQLite|@earendil-works\/pi-durable on Cloudflare DO|WAITING_FOR_HUMAN|Starting Authority Mode|deploy\.workers\.cloudflare\.com|Set up application|Worker → Domains tab|Toggle Production \*\.workers\.dev ON/,
  );

  const colsBlock = initial.blocks.find(b => b.type === "columns");
  assert.ok(colsBlock);
  const emptyCard = colsBlock.columns[0].find(b => b.type === "empty");
  assert.ok(emptyCard);
  assert.equal(emptyCard.command_line, undefined);
  assert.doesNotMatch(serializedInitial, /--config worker\/wrangler\.jsonc/);
  const deployCode = colsBlock.columns[0].find(b => b.type === "code");
  assert.ok(deployCode);
  assert.equal(deployCode.language, "bash");
  assert.equal(
    deployCode.code,
    [
      "git clone https://github.com/dinkuskit/pi.git && cd pi/worker",
      "npm ci && npx wrangler secret put PI_WORKER_TOKEN && npx wrangler deploy",
    ].join("\n"),
  );
  assert.equal(emptyCard.actions[0].type, "link");
  assert.equal(emptyCard.actions[0].label, "Open Worker setup guide");
  assert.equal(
    emptyCard.actions[0].target.url,
    "https://github.com/dinkuskit/pi/blob/main/worker/README.md",
  );
  const diagnostics = colsBlock.columns[0].find(b => b.type === "accordion");
  assert.ok(diagnostics);
  assert.equal(diagnostics.label, "Advanced diagnostics");
  assert.equal(diagnostics.default_open, false);

  const form = colsBlock.columns[1].find(b => b.type === "form" && b.block_id === "pi-connect-form");
  assert.ok(form);
  assert.ok(form.fields.find(f => f.action_id === "workerUrl"));
  assert.ok(form.fields.find(f => f.action_id === "workerToken"));
  const authorityField = form.fields.find(f => f.action_id === "authorityMode");
  assert.ok(authorityField);
  assert.equal(authorityField.label, "Access mode");
  assert.deepEqual(authorityField.options, [
    { label: "Read only (inspect and answer)", value: "read_only" },
    { label: "Suggest changes (always requires your approval)", value: "propose_with_approval" },
  ]);
  const checkboxField = form.fields.find(f => f.action_id === "enabledCollections");
  assert.ok(checkboxField);
  assert.equal(checkboxField.options.some(o => o.value === "case_studies"), true);

  // Saving with a blank token stores local settings only — must NOT claim "Worker connected".
  const savedUnverified = await admin(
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
  assert.doesNotThrow(() => validateBlockResponse(savedUnverified));
  assert.equal(savedUnverified.toast?.type, "success");
  assert.match(savedUnverified.toast?.message ?? "", /Pi settings saved.*PI_WORKER_TOKEN/);
  assert.doesNotMatch(savedUnverified.toast?.message ?? "", /Worker connected/i);
  assert.equal(savedUnverified.blocks.find(b => b.type === "stats")?.items[0]?.value, "Setup required");

  // Saving with a verified token confirms Worker connectivity and transitions to Connect your AI account.
  const verifiedHost = createHost({
    role: 50,
    collections: [{ slug: "pages", label: "Pages" }],
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      return Response.json({ ok: true, scope: body.scope, binding: body.binding, revision: "r1", providers: [] });
    },
  });
  const verified = await admin(
    verifiedHost.route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://pi-assistant.example.workers.dev",
        workerToken: "verified-token-123",
        authorityMode: "propose_with_approval",
        enabledCollections: ["pages"],
      },
    }),
    verifiedHost.ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(verified));
  assert.equal(verified.toast?.type, "success");
  assert.match(verified.toast?.message ?? "", /Worker connected/);
  assert.equal(verified.blocks.find(b => b.type === "stats")?.items[0]?.value, "Connect your AI account");
});

test("surfaces all four plain-English capability states and hides technical details in Advanced diagnostics", async () => {
  // 1. Setup required (non-admin and admin) with zero jargon or broken deploy link.
  for (const role of [40, 50]) {
    const bare = createHost({ role, collections: [{ slug: "articles", label: "Articles" }] });
    const page = await admin(bare.route({ type: "page_load" }), bare.ctx);
    assert.doesNotThrow(() => validateBlockResponse(page));
    const stats = page.blocks.find(b => b.type === "stats");
    assert.equal(stats?.items[0]?.value, "Setup required");
    assert.doesNotMatch(
      JSON.stringify(page.blocks),
      /Awaiting Worker|WAITING_FOR_HUMAN|deploy\.workers\.cloudflare\.com/,
    );
  }

  // 2. Temporarily unavailable when Worker verification fails during setup.
  const unreachableSetup = createHost({
    role: 50,
    httpFetch: async () => {
      throw new Error("network unreachable");
    },
  });
  const failedSetup = await admin(
    unreachableSetup.route({
      type: "form_submit",
      action_id: "save_connection",
      values: {
        workerUrl: "https://unreachable.example.workers.dev",
        workerToken: "secret-token",
        authorityMode: "read_only",
      },
    }),
    unreachableSetup.ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(failedSetup));
  assert.equal(failedSetup.blocks.find(b => b.type === "stats")?.items[0]?.value, "Temporarily unavailable");

  // 3. Connect your AI account when Worker is connected but no provider is selected yet.
  const noProviderHost = connectedHost();
  const awaitingAccount = await admin(noProviderHost.route({ type: "page_load" }), noProviderHost.ctx);
  assert.doesNotThrow(() => validateBlockResponse(awaitingAccount));
  assert.equal(awaitingAccount.blocks.find(b => b.type === "stats")?.items[0]?.value, "Connect your AI account");
  assert.doesNotMatch(
    JSON.stringify(awaitingAccount.blocks),
    /Awaiting Worker|WAITING_FOR_HUMAN|deploy\.workers\.cloudflare\.com/,
  );

  // 4. Ready when Worker and AI account are connected, with diagnostics collapsed in Settings.
  const readyHost = connectedHost({ provider: testSubscription });
  const readyPage = await admin(readyHost.route({ type: "page_load" }), readyHost.ctx);
  assert.doesNotThrow(() => validateBlockResponse(readyPage));
  assert.equal(readyPage.blocks.find(b => b.type === "stats")?.items[0]?.value, "Ready");
  const settingsRight = readyPage.blocks.find(b => b.type === "tab").panels[3].blocks[0].columns[1];
  const settingsDiag = settingsRight.find(b => b.type === "accordion");
  assert.ok(settingsDiag);
  assert.equal(settingsDiag.label, "Advanced diagnostics");
  assert.equal(settingsDiag.default_open, false);

  // 5. Temporarily unavailable when connected Worker becomes unreachable during provider check.
  const unreachableWorkspace = connectedHost(
    { provider: testSubscription },
    {
      httpFetch: async () => {
        throw new Error("worker offline");
      },
    },
  );
  const offlinePage = await piAction(unreachableWorkspace, "pi_list");
  assert.doesNotThrow(() => validateBlockResponse(offlinePage));
  assert.equal(offlinePage.blocks.find(b => b.type === "stats")?.items[0]?.value, "Temporarily unavailable");

  // 6. Temporarily unavailable when a normal Send fails with an unreachable Worker (both immediately and after reload, without retrying).
  let sendAttempts = 0;
  const unreachablePrompt = connectedHost(
    { provider: testSubscription },
    {
      httpFetch: async () => {
        sendAttempts += 1;
        throw new Error("worker unreachable");
      },
    },
  );
  const failedPrompt = await ask(unreachablePrompt, "Check my draft");
  assert.doesNotThrow(() => validateBlockResponse(failedPrompt));
  assert.equal(failedPrompt.blocks.find(b => b.type === "stats")?.items[0]?.value, "Temporarily unavailable");
  assert.match(JSON.stringify(failedPrompt.blocks), /Outcome unconfirmed/i);

  const reloadedAfterFailure = await admin(
    unreachablePrompt.route({ type: "page_load" }),
    unreachablePrompt.ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(reloadedAfterFailure));
  assert.equal(
    reloadedAfterFailure.blocks.find(b => b.type === "stats")?.items[0]?.value,
    "Temporarily unavailable",
  );
  assert.match(JSON.stringify(reloadedAfterFailure.blocks), /Outcome unconfirmed/i);
  assert.equal(sendAttempts, 1);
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

function connectedHost(overrides = {}, options = {}) {
  return createHost({
    role: 50,
    initialConnection: {
      workerUrl: "https://pi-durable-assistant.example.workers.dev",
      model: "anthropic/claude-opus-4.6:high",
      workerToken: "example",
      workerBinding: "sample-worker-binding",
      authorityMode: "read_only",
      enabledCollections: ["pages"],
      ...overrides,
      provider: undefined,
      choices: overrides.provider ? [{actor:"u1", provider:overrides.provider,
        model:overrides.model ?? "anthropic/claude-opus-4.6:high"}] : [],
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

const DEFAULT_SITE_URL = "https://site.example.test";
const siteScope = (binding = "sample-worker-binding", siteId = DEFAULT_SITE_URL) =>
  `${encodeURIComponent(siteId)}:${encodeURIComponent(binding)}`;
const turnKey = (actor = "u1", binding = "sample-worker-binding", siteId = DEFAULT_SITE_URL) =>
  `active_turn:${encodeURIComponent(siteScope(binding, siteId))}:${encodeURIComponent(actor)}`;
const copyKey = (actor = "u1", binding = "sample-worker-binding", siteId = DEFAULT_SITE_URL) =>
  `reply_copy:${encodeURIComponent(siteScope(binding, siteId))}:${encodeURIComponent(actor)}`;
const TURN_KEY = turnKey();
const COPY_KEY = copyKey();

test("a mismatched model never sends the prompt or refreshes the wrong provider", async () => {
  for (const [model, providerId] of [
    ["openai-codex/gpt-6.1-sol:high", "anthropic"],
    ["anthropic/claude-opus-4.6:high", "openai-codex"],
    ["xai/grok-4.7:high", "anthropic"],
  ]) {
    const calls = [];
    const host = connectedHost({
      model, provider: { ...testSubscription, providerId },
    }, {
      httpFetch: async url => { calls.push(url); return Response.json({ access_token: "fresh" }); },
    });
    const page = await ask(host, "Private store question");
    assert.deepEqual(calls, []);
    assert.equal(page.toast.type, "error");
    assert.match(page.toast.message, /model/i);
    assert.equal(await host.ctx.kv.get(TURN_KEY), null);
  }
});

test("does not let a late prompt completion overwrite a newer active turn", async () => {
  let started = 0;
  let releaseFirst;
  const gate = new Promise(resolve => {
    releaseFirst = resolve;
  });
  const { ctx, route } = connectedHost(
    {
      provider: testSubscription,
    },
    {
      httpFetch: async () => {
        started += 1;
        const order = started;
        if (order === 1) await gate;
        return answer(`reply-${order}`);
      },
    },
  );
  const first = admin(
    route({ type: "form_submit", action_id: await promptButton({ctx,route}), values: { prompt: "Prompt A" } }),
    ctx,
  );
  await waitUntil(() => started === 1);
  const second = await admin(
    route({ type: "form_submit", action_id: await promptButton({ctx,route}), values: { prompt: "Prompt B" } }),
    ctx,
  );
  assert.match(JSON.stringify(second), /Prompt B/);
  releaseFirst();
  const original = await first;
  assert.match(JSON.stringify(original.blocks), /reply-1/);
  assert.doesNotMatch(JSON.stringify(original.blocks), /Prompt B|reply-2/);
  assert.match(original.toast.message, /task changed/i);
  const turn = await ctx.kv.get(TURN_KEY);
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

test("does not clear a newer active turn when an older status check finishes late", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        [TURN_KEY]: {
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
    if (name !== TURN_KEY) return;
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
  await ctx.kv.set(TURN_KEY, {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseDelete();
  await statusCheck;
  const turn = await ctx.kv.get(TURN_KEY);
  assert.equal(turn?.prompt, "New prompt");
});

test("does not let a late steer overwrite a newer active turn", async () => {
  const { ctx, route } = connectedHost(
    {},
    {
      initialKv: {
        [TURN_KEY]: {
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
    if (name !== TURN_KEY) return;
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
  await originalSet(TURN_KEY, {
    turnId: "turn-new",
    prompt: "New prompt",
    status: "running",
    lastUpdate: "new",
  });
  releaseWrite();
  await steer;
  const turn = await ctx.kv.get(TURN_KEY);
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
    workerUrl, model: "Select a Pi model", workerToken: "default", authorityMode: "read_only", enabledCollections: ["pages"],
  });
  const next = createHost({ initialConnection: record });
  const reloaded = await admin(next.route({ type: "page_load" }), next.ctx);
  validateBlockResponse(reloaded);
  assert.ok(JSON.stringify(reloaded.blocks).includes(workerUrl));
  assert.ok(!JSON.stringify(reloaded.blocks).includes("pi-connect-form"));
});

async function promptButton({ ctx, route }) {
  const page = await admin(route({type:"page_load"}),ctx);
  const panel = page.blocks.find(block=>block.type==="tab").panels[0];
  return panel.blocks[0].columns[0].find(block=>block.block_id==="pi-prompt-form").submit.action_id;
}
const ask = async (host, prompt) =>
  admin(host.route({ type: "form_submit", action_id: await promptButton(host), values: { prompt } }), host.ctx);
const testSubscription = { scope:"personal", id: "current", providerId: "anthropic", label: "Anthropic", authType: "api_key" };
function answer(reply, status = "completed") {
  return Response.json({ ok: true, scope:"personal", binding: "sample-worker-binding", id: "current", model: "claude-opus-4.6:high", status, reply });
}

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

test("a delayed task reservation cannot send after the task or settings changed", async () => {
  for (const change of ["task", "settings"]) {
    let calls = 0;
    const host = connectedHost({ provider: testSubscription }, {
      httpFetch: async () => { calls++; return Response.json({}); },
    });
    const reserve = host.ctx.kv.compareAndSet;
    const replacement = { turnId: "later", prompt: "New task", status: "running", lastUpdate: "New" };
    host.ctx.kv.compareAndSet = async (...args) => {
      const result = await reserve(...args);
      if (args[0] === TURN_KEY && args[2].deadlineAt) {
        if (change === "task") await host.ctx.kv.set(TURN_KEY, replacement);
        else await host.ctx.settings.delete("connection");
      }
      return result;
    };
    const result = await ask(host, "Never send");
    assert.equal(calls, 0);
    assert.equal(result.toast.type, "error");
    const task = await host.ctx.kv.get(TURN_KEY);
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
    const host = connectedHost({ model, provider: { ...testSubscription, providerId: model.split("/")[0] } }, {
      httpFetch: async () => { calls++; return response(); },
    });
    const result = await ask(host, "Check my draft");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    assert.equal((await host.ctx.kv.get(TURN_KEY)).status, "unconfirmed");
    assert.notEqual(result.toast.type, "success");
    for (const page of [result, reload]) {
      assert.match(JSON.stringify(page.blocks), /outcome unconfirmed/i);
      assert.doesNotMatch(JSON.stringify(page.blocks), /Model Response|Waiting for a response/);
    }
    assert.equal(calls, 1);
  }
});

test("replies at the Block Kit string limit are shown in full", async () => {
  for (const text of ["A".repeat(62_000), "🌿".repeat(16_384)]) {
    const host = connectedHost({ provider: testSubscription }, {
      httpFetch: async () => answer(text),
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
  const host = connectedHost({ provider: testSubscription }, {
    httpFetch: async () => { sends++; return answer(text); },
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
  await host.ctx.kv.delete(TURN_KEY);
  const reloaded = await admin(host.route({ type: "page_load" }), host.ctx);
  assert.match(JSON.stringify(reloaded), /Open saved reply/);
  assert.match(JSON.stringify(await admin(host.route(more), host.ctx)), /End of reply/);
  const other = host.route(more);
  other.user.id = "other";
  assert.equal((await admin(other, host.ctx)).toast.type, "error");
  assert.equal(sends, 1);
});

test("an oversized reply keeps the workspace and clear control usable after reload", async () => {
  for (const text of ["A".repeat(70_000), "🌿".repeat(20_000)]) {
    const host = connectedHost({ provider: testSubscription }, {
      httpFetch: async () => answer(text),
    });
    const result = await ask(host, "Large draft");
    const reload = await admin(host.route({ type: "page_load" }), host.ctx);
    assert.equal((await host.ctx.kv.get(TURN_KEY)).lastUpdate, text);
    for (const page of [result, reload]) {
      const checked = validateBlockResponse(page);
      assert.equal(checked.valid, true, JSON.stringify(checked.errors));
      assert.match(JSON.stringify(page.blocks), /preview shortened/i);
      assert.match(JSON.stringify(page.blocks), /Clear task/);
      assert.match(JSON.stringify(page.blocks), /Approval Queue/);
    }
  }
});

test("a prompt past its deadline warns on reload without retrying or losing a late reply", async () => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let calls = 0;
  const host = connectedHost({ provider: testSubscription }, {
    httpFetch: async () => { calls++; started.resolve(); return reply.promise; },
  });
  const prompt = ask(host, "Check my draft");
  await started.promise;
  const turn = await host.ctx.kv.get(TURN_KEY);
  const reload = async () => JSON.stringify((await admin(host.route({ type: "page_load" }), host.ctx)).blocks);
  assert.match(await reload(), /Waiting for a response/);
  await host.ctx.kv.set(TURN_KEY, { ...turn, deadlineAt: Date.now() - 1 });
  const interrupted = await reload();
  reply.resolve(answer("Late answer"));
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
  const host = connectedHost({ provider: testSubscription }, {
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
  replies[0].resolve(answer("first reply"));
  const late = await first;
  replies[1].resolve(answer("second reply"));
  const latest = await second;
  assert.notEqual(late.toast?.type, "success");
  assert.match(JSON.stringify(late.blocks), /first reply/);
  assert.doesNotMatch(JSON.stringify(latest.blocks), /first reply/);
  assert.equal(latest.toast?.type, "success");
  assert.equal((await host.ctx.kv.get(TURN_KEY)).prompt, "Second");
  const third = ask(host, "Third");
  await waitUntil(() => replies.length === 3);
  replies[2].resolve(answer("third reply"));
  assert.equal((await third).toast?.type, "success");
  assert.equal((await host.ctx.kv.get(TURN_KEY)).prompt, "Third");
});

test("failed writes never confirm a prompt, steer, or clear", async () => {
  const prior = { turnId: "kept", prompt: "Original", status: "running", lastUpdate: "Waiting" };
  let calls = 0;
  const host = connectedHost({ provider: testSubscription }, {
    initialKv: { [TURN_KEY]: prior }, httpFetch: async () => { calls++; return Response.json({}); },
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
    assert.deepEqual(await ctx.kv.get(TURN_KEY), prior);
  }
  assert.equal(calls, 0);
});

test("long replies stay readable after supersession or a failed active-task save", async () => {
  for (const displaced of [true, false]) {
    for (const text of ["Q".repeat(70 * 1024), "🌿".repeat(23_000), "X".repeat(300_000) + "end"]) {
      let sends = 0;
      const host = connectedHost({ provider: testSubscription }, {
        httpFetch: async () => {
          sends++;
          if (displaced) {
            await host.ctx.kv.set(TURN_KEY, { turnId: "next", prompt: "Other", status: "running", lastUpdate: "Waiting" });
          } else {
            host.ctx.kv.compareAndSet = async () => ({ applied: false });
          }
          return answer(text);
        },
      });
      let page = await ask(host, "Original");
      const active = await host.ctx.kv.get(TURN_KEY);
      assert.equal(active.prompt, displaced ? "Other" : "Original");
      assert.ok((await host.ctx.kv.get(COPY_KEY))?.text === text);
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
      assert.deepEqual(await host.ctx.kv.get(TURN_KEY), active);
    }
  }
});

test("a lost reply save reports uncertainty and never calls the provider twice", async () => {
  let calls = 0;
  const host = connectedHost({ provider: testSubscription }, {
    httpFetch: async () => {
      calls++;
      host.ctx.kv.compareAndSet = async () => ({ applied: false });
      return answer("One reply");
    },
  });
  const result = await ask(host, "Test reply");
  assert.equal(result.toast?.type, "error");
  assert.match(JSON.stringify(result.blocks), /One reply/);
  assert.equal(calls, 1);
  assert.notEqual((await host.ctx.kv.get(TURN_KEY)).status, "completed");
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

test("initial setup cannot replace a connected Worker, even after a concurrent save", async () => {
  const host = connectedHost({ provider: testSubscription });
  const original = await host.ctx.settings.get("connection");
  for (const workerUrl of [JSON.parse(original).workerUrl, "https://replacement.example.test"]) {
    const result = await submit(host,"save_connection",{workerUrl, workerToken:"replacement"});
    assert.match(JSON.stringify(result),/connection changed/i);
    assert.equal(await host.ctx.settings.get("connection"),original);
  }
  const fresh = createHost({role:50});
  const save = workerUrl => submit(fresh,"save_connection",{workerUrl});
  const results = await Promise.all([save("https://first.example.test"),save("https://second.example.test")]);
  assert.equal(results.filter(page=>page.toast?.type === "success").length,1);
});

test("only a current disconnect button can free a Worker slot for new setup", async () => {
  const host = connectedHost();
  const initial = await admin(host.route({type:"page_load"}),host.ctx);
  const disconnect = initial.blocks.find(b=>b.type==="tab").panels[3].blocks[0].columns[1]
    .find(b=>b.type==="actions").elements.find(b=>b.action_id==="disconnect");
  assert.equal(disconnect.value,binding+".");
  const changed = connectedHost({provider:testSubscription});
  const before = await changed.ctx.settings.get("connection");
  await piAction(changed,"disconnect",disconnect.value);
  assert.equal(await changed.ctx.settings.get("connection"),before);
  await piAction(host,"disconnect",disconnect.value);
  assert.equal(await host.ctx.settings.get("connection"),null);
  const saved = await submit(host,"save_connection",{workerUrl:"https://replacement.example.test"});
  assert.equal(saved.toast?.type,"success");
  await piAction(host,"disconnect",disconnect.value);
  const next = JSON.parse(await host.ctx.settings.get("connection"));
  assert.equal(next.workerUrl,"https://replacement.example.test");
  assert.equal(next.provider,undefined);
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
  const current = await host.ctx.kv.get(TURN_KEY);
  for (const action of [actions.note, actions.clear]) {
    const response = await admin(host.route(action), host.ctx);
    assert.equal(response.toast?.type, "error");
    assert.deepEqual(await host.ctx.kv.get(TURN_KEY), current);
  }
});

test("a note entered during a model call survives alongside the response", async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const host = connectedHost({ provider: testSubscription }, {
    httpFetch: async () => { started.resolve(); return gate.promise; },
  });
  const request = ask(host, "Draft");
  await started.promise;
  const page = await admin(host.route({ type: "page_load" }), host.ctx);
  const noted = await admin(host.route(taskActions(page).note), host.ctx);
  assert.equal(noted.toast?.type, "info");
  gate.resolve(answer("Model reply"));
  const response = await request;
  assert.equal(response.toast?.type, "success");
  const reload = await admin(host.route({ type: "page_load" }), host.ctx);
  validateBlockResponse(reload);
  assert.match(JSON.stringify(reload.blocks), /Keep me/);
  assert.match(JSON.stringify(reload.blocks), /Model reply/);
});

test("a completed reply can be cleared from the reloaded workspace", async () => {
  const host = connectedHost({ provider: testSubscription }, {
    httpFetch: async () => answer("Stored reply"),
  });
  await ask(host, "A question");
  const page = await admin(host.route({ type: "page_load" }), host.ctx);
  const actions = page.blocks.find(b => b.type === "tab").panels[0].blocks
    .find(b => b.type === "columns").columns[1].find(b => b.type === "actions");
  const clear = actions?.elements.find(item => item.action_id === "check_status");
  assert.ok(clear?.value);
  const result = await admin(host.route({ type: "block_action", action_id: clear.action_id, value: clear.value }), host.ctx);
  assert.equal(await host.ctx.kv.get(TURN_KEY), null);
  assert.doesNotMatch(JSON.stringify(result.blocks), /Stored reply/);
});

const piAction = (host, action_id, value) => admin(host.route({type:"block_action", action_id, value}), host.ctx);
const binding = "sample-worker-binding";
const mockView = {
  ok:true, scope:"personal", binding, revision:"one",
  providers:[{id:"xai", name:"xAI", account:"xAI (Grok subscription)", subscription:true, key:true}],
};
const submit = (host, action_id, values) => admin(host.route({type:"form_submit", action_id, values}), host.ctx);

test("provider actions require a signed-in identity even for administrators", async () => {
  for (const role of [40, 49, 50]) {
    let calls = 0;
    const host = connectedHost({}, {role, httpFetch:async () => {calls++;return Response.json(mockView);}});
    host.route = input => ({input,user:{role}});
    for (const result of [
      await piAction(host,"pi_list"),
      await piAction(host,"pi_start_xai",binding+".one"),
      await piAction(host,"pi_cancel",binding+".one"),
      await piAction(host,"pi_logout",binding+".one"),
      await submit(host,"pi_key."+binding+".one",{secret:"synthetic",providerId:"meta"}),
    ]) {
      assert.equal(result.toast?.type, "error");
      assert.doesNotMatch(JSON.stringify(result.blocks), /Grok subscription|synthetic/);
    }
    assert.equal(calls, 0);
  }
});

test("the picker uses Worker methods and omits unsupported options and old sign-in handlers", async () => {
  const calls = [];
  const host = connectedHost({}, {httpFetch:async (url, init) => {
    assert.equal(init.redirect,"manual");
    assert.equal(url,"https://pi-durable-assistant.example.workers.dev/pi");
    calls.push(JSON.parse(init.body));
    return Response.json(mockView);
  }});
  const page = await piAction(host, "pi_list");
  assert.equal(validateBlockResponse(page).valid,true);
  assert.match(JSON.stringify(page),/pi_start_xai/);
  assert.doesNotMatch(JSON.stringify(page),/OpenAI|Anthropic|oauth_openai|apiKey|access token/i);
  await piAction(host, "start_oauth_muse");
  await piAction(host, "poll_oauth_device");
  await submit(host, "save_subscription_key", {providerId:"meta",apiKey:"legacy"});
  assert.deepEqual(calls, [{action:"list",actor:"u1",scope:"personal",binding}]);
  assert.equal(await host.ctx.kv.get("pending_oauth"),null);
});

test("an old tab cannot send a key to a new Worker or use an empty provider choice", async () => {
  let calls = 0;
  const host = connectedHost({}, {httpFetch:async () => {calls++; return Response.json(mockView);}});
  const stale = await submit(host, "pi_key.different-worker-binding.one", {secret:"synthetic",providerId:"meta"});
  const blank = await submit(host, "pi_key."+binding+".one", {secret:"synthetic",providerId:"choose"});
  for (const result of [stale,blank]) {
    assert.equal(result.toast.type,"error");
    assert.doesNotMatch(JSON.stringify(result),/synthetic/);
  }
  assert.equal(calls,0);
});

test("unbound or unauthenticated stores cannot contact the Worker", async () => {
  for (const overrides of [{workerToken:"default"},{workerBinding:undefined}]) {
    let calls = 0;
    const host = connectedHost(overrides,{httpFetch:async () => {calls++;return Response.json(mockView);}});
    assert.equal((await piAction(host,"pi_list")).toast.type,"error");
    assert.equal(calls,0);
  }
});

test("model selection requires a matching Worker, revision, catalog and settings save", async () => {
  for (const failure of ["binding","revision","catalog","conflict","lost","redirect"]) {
    const view = { ...mockView, active:{...testSubscription, models:["model-one"]} };
    const host = connectedHost({}, {httpFetch:async () => {
      if (failure === "redirect") return Response.redirect("https://example.test/other");
      if (failure === "lost") await host.ctx.settings.delete("connection");
      if (failure === "binding") view.binding = "other";
      if (failure === "revision") view.revision = "two";
      if (failure === "catalog") view.active.models = ["different"];
      return Response.json(view);
    }});
    if (failure === "conflict") host.ctx.settings.compareAndSet = async () => ({applied:false});
    const result = await submit(host, "pi_model."+binding+".one", {model:"model-one"});
    assert.equal(result.toast?.type,"error",failure);
    assert.equal(JSON.parse(await host.ctx.settings.get("connection"))?.choices?.length ?? 0, 0);
  }
});

test("legacy provider fields never become Pi credentials or leave EmDash", async () => {
  let calls=0;
  const host = connectedHost({subscriptionAuth:{providerId:"meta",access:"legacy-record",refresh:"legacy-record"}}, {
    httpFetch:async () => {calls++;return Response.json(mockView);},
  });
  const page = await ask(host,"Example");
  assert.equal(calls,0);
  assert.notEqual(page.toast.type,"success");
  assert.doesNotMatch(JSON.stringify(page),/legacy-record/);
  assert.match(JSON.stringify(page),/Connect a provider/);
});

test("one request uses the selected Pi model, keeps its reported model, and fits the bridge budget", async () => {
  const host = connectedHost({provider:testSubscription,model:"anthropic/fixture"}, {httpFetch:async (_,init)=>{
    const body = JSON.parse(init.body);
    assert.equal(body.model,"fixture");
    assert.equal(body.action,"turn");
    assert.ok(body.deadlineAt > Date.now() && body.deadlineAt <= Date.now() + 25_000);
    return Response.json({ok:true,scope:"personal",binding,id:"current",model:"fixture",responseModel:"fixture-resolved",status:"completed",reply:"Answer"});
  }});
  const calls = meterPrompt(host);
  const response = await ask(host, "Draft");
  assert.equal(response.toast.type,"success");
  assert.match(JSON.stringify(response),/fixture-resolved/);
  assert.ok(calls.length <= 30);
  assert.equal(calls.filter(x=>x==="http.fetch").length,1);
});

test("mismatched turn receipts cannot confirm or display an answer", async () => {
  for (const change of [{id:"other"},{model:"other"},{binding:"other"},{ok:false}]) {
    const host = connectedHost({provider:testSubscription}, {httpFetch:async () =>
      Response.json({...await answer("Unrelated answer").json(),...change})});
    const result = await ask(host,"Test");
    assert.doesNotMatch(JSON.stringify(result),/Unrelated answer/);
    assert.equal((await host.ctx.kv.get(TURN_KEY)).status,"unconfirmed");
  }
});

test("safe guidance and truncated text survive reload without raw errors or replay", async () => {
  for (const [status, reason, reply, expected] of [
    ["failed","renew","",/prompt was not sent/],["failed","auth","",/sign-in/],["failed","billing","",/billing/],["failed","access","",/access/],
    ["failed","timeout","",/prompt was not sent/],["failed","limit","",/rate limit/],["truncated",undefined,"",/shorter response/],
    ["truncated",undefined,"A partial reply",/A partial reply/],
  ]) {
    let calls=0;
    const host = connectedHost({provider:testSubscription}, {httpFetch:async () => {
      calls++;
      return Response.json({...await answer(reply,status).json(),reason,error:"raw-sensitive-data"});
    }});
    const initial = await ask(host,"Test");
    const reload = await admin(host.route({type:"page_load"}),host.ctx);
    for (const page of [initial,reload]) {
      assert.match(JSON.stringify(page),expected);
      assert.doesNotMatch(JSON.stringify(page),/raw-sensitive-data/);
    }
    assert.equal(calls,1);
  }
});

test("replacing the bearer on the same Worker keeps the grant reachable and expires the old form", async () => {
  const contacted = [];
  const host = connectedHost({provider:testSubscription}, {httpFetch:async (url, init) => {
    const body = JSON.parse(init.body);
    contacted.push(body.action);
    assert.equal(body.binding, binding);
    assert.equal(init.headers.authorization,"Bearer replacement");
    return Response.json({...mockView, active:{...testSubscription,models:["fixture"]}});
  }});
  await submit(host, "worker_token_"+binding, {workerToken:"replacement"});
  const stale = await submit(host, "pi_key."+binding+".one", {secret:"synthetic",providerId:"meta"});
  assert.equal(stale.toast?.type,"error");
  const result = await piAction(host,"pi_list");
  assert.match(JSON.stringify(result),/Sign out of Pi/);
  assert.deepEqual(contacted,["list","list"]);
});

test("a failed answer save leaves its overflow copy reachable even after clearing a stalled task", async () => {
  const text = "Q".repeat(200_000) + "end";
  const host = connectedHost({provider:testSubscription}, {httpFetch:async () => answer(text)});
  const write = host.ctx.kv.compareAndSet;
  host.ctx.kv.compareAndSet = async (key,rev,next) => next.status==="completed" ? {applied:false} : write(key,rev,next);
  const result = await ask(host, "Large draft");
  assert.equal(result.toast.type,"error");
  const stalled = await host.ctx.kv.get(TURN_KEY);
  const reload = () => admin(host.route({type:"page_load"}), host.ctx);
  assert.ok(JSON.stringify(await reload()).includes("Open saved reply"));
  await piAction(host, "check_status", stalled.turnId);
  assert.ok(JSON.stringify(await reload()).includes("Open saved reply"));
  assert.equal((await host.ctx.kv.get(COPY_KEY)).text.length,text.length);
});

test("the token form verifies the same Worker before saving and rejects stale submissions", async () => {
  let allowed = false;
  const calls = [];
  const host = connectedHost({provider:testSubscription},{httpFetch:async (_,init) => {
    calls.push(JSON.parse(init.body));
    if (!allowed) return Response.json({}, {status:401});
    return Response.json({...mockView,active:{...testSubscription,models:["fixture"]}});
  }});
  const initial = await admin(host.route({type:"page_load"}),host.ctx);
  const form = initial.blocks.find(b=>b.type==="tab").panels[3].blocks[0].columns[0]
    .find(b=>b.block_id==="pi-update-worker-token");
  const change = () => submit(host,form.submit.action_id,{workerToken:"new-fixture"});
  const before = await host.ctx.settings.get("connection");
  assert.equal((await change()).toast.type,"error");
  assert.equal(await host.ctx.settings.get("connection"),before);
  allowed = true;
  const updated = await change();
  assert.equal(updated.toast.type,"success");
  assert.doesNotMatch(JSON.stringify(updated),/new-fixture/);
  assert.equal((await change()).toast.type,"error");
  assert.deepEqual(calls,Array(2).fill({binding,actor:"u1",action:"list",scope:"personal"}));
  const current = JSON.parse(await host.ctx.settings.get("connection"));
  assert.deepEqual(current.choices[0].provider,testSubscription);
  assert.notEqual(current.workerBinding,binding);
  assert.equal(current.credentialBinding,binding);
});

test("an interrupted reply remains a partial draft after reload without another send", async () => {
  let sends = 0;
  const host = connectedHost({provider:testSubscription},{
    httpFetch:async () => {sends++;return answer("Draft fragment","interrupted");},
  });
  for (const page of [await ask(host,"Draft"),await admin(host.route({type:"page_load"}),host.ctx)]) {
    assert.match(JSON.stringify(page),/Draft fragment/);
    assert.match(JSON.stringify(page),/Response interrupted/);
    assert.notEqual(page.toast?.type,"success");
  }
  assert.equal(sends,1);
});

test("a stale prompt cannot cross a model, account or Worker change", async () => {
  for (const change of [{ model:"anthropic/other" }, { provider:{ ...testSubscription, id:"other" } },
    {workerBinding:"new-worker-binding"}, {provider:undefined}]) {
    let requests=0;
    const host = connectedHost({provider:testSubscription}, {role:40,httpFetch:async () => {
      requests++;
      return answer("wrong destination");
    }});
    const original = await promptButton(host);
    const row = await host.ctx.settings.getVersioned("connection");
    const next = JSON.parse(row.value);
    if (change.workerBinding) next.workerBinding = change.workerBinding;
    else Object.assign(next.choices[0], change);
    await host.ctx.settings.compareAndSet("connection", row.revision, JSON.stringify(next));
    const result = await submit(host, original, {prompt:"Private draft"});
    assert.equal(requests,0);
    assert.equal(result.toast?.type,"error");
    assert.match(result.toast.message,/reload/i);
    assert.equal(await host.ctx.kv.get(TURN_KEY),null);
  }
});

test("a prompt rendered before login cannot use a newly selected provider", async () => {
  let requests=0;
  const host = connectedHost({provider:testSubscription},{httpFetch:async () => {requests++;return answer("wrong");}});
  const result = await submit(host,"ask_agent",{prompt:"Private draft"});
  assert.equal(requests,0);
  assert.equal(result.toast?.type,"error");
  assert.equal(await host.ctx.kv.get(TURN_KEY),null);
});

test("a Copilot button requires explicit policy consent before requesting a device code", async () => {
  const calls = [];
  const host = connectedHost({}, {httpFetch:async (_,init)=>{
    calls.push(JSON.parse(init.body));
    return Response.json({...mockView,providers:[{id:"github-copilot",name:"GitHub Copilot",account:"GitHub Copilot",subscription:true,key:true}]});
  }});
  const page = await piAction(host,"pi_start_github-copilot",binding+".one");
  assert.ok(validateBlockResponse(page).valid);
  assert.match(JSON.stringify(page),/enable additional models/i);
  assert.deepEqual(calls.map(c=>c.action),["list"]);
  const confirm = page.blocks.find(b=>b.type==="tab").panels[1].blocks.flatMap(b=>b.elements??[])
    .find(b=>b.action_id==="pi_allow_copilot");
  await piAction(host,confirm.action_id,confirm.value);
  assert.equal(calls[1].action,"start");
  assert.equal(calls[1].allowModelChanges,true);
});

test("Meta discloses API activation before entering the Pi device flow",async()=>{
  const providers=[{id:"meta",name:"Meta",key:true,account:"Meta (Muse subscription)"}];
  const calls=[];
  const host=connectedHost({}, {httpFetch:async(_,init)=>{
    calls.push(JSON.parse(init.body));
    return Response.json({...mockView,providers});
  }});
  const page=await piAction(host,"pi_start_meta",binding+".one");
  assert.ok(validateBlockResponse(page).valid);
  assert.match(JSON.stringify(page),/pay-as-you-go/);
  assert.deepEqual(calls.map(c=>c.action),["list"]);
  await piAction(host,"pi_allow_meta",binding+".one");
  assert.equal(calls[1].allowApiAccess,true);
});

test("Pi account buttons follow the library even for a newly added provider",async()=>{
  const providers=["anthropic","future"].map(id=>({id,name:id,key:true,account:id+" personal"}));
  const host=connectedHost({}, {httpFetch:async()=>Response.json({...mockView,providers})});
  const page=await piAction(host,"pi_list");
  assert.ok(validateBlockResponse(page).valid);
  for (const p of providers) assert.ok(JSON.stringify(page).includes("pi_start_"+p.id));
});

test("a subscription credential cannot be submitted as an API key", async () => {
  let calls = 0;
  const host = connectedHost({}, {httpFetch:async () => {calls++; return Response.json(mockView);}});
  const response = await submit(host,"pi_key."+binding+".one",{providerId:"anthropic",secret:"sk-ant-oat-fixture"});
  assert.equal(calls,0);
  assert.match(response.toast?.message,/Anthropic API key/);
  assert.doesNotMatch(JSON.stringify(response),/sk-ant-oat/);
});

test("every saved page of a partial answer retains its warning after another task", async () => {
  for (const status of ["interrupted","truncated"]) {
    const host = connectedHost({provider:testSubscription},{
      httpFetch:async () => answer("Q".repeat(200_000),status),
    });
    await ask(host, "Long draft");
    const copy = await host.ctx.kv.get(COPY_KEY);
    await host.ctx.kv.set(TURN_KEY,{turnId:"other",status:"completed",lastUpdate:"Other draft"});
    for (const offset of [0,131072]) {
      const page = await piAction(host,"copy_part_"+offset,copy.turnId);
      assert.equal(validateBlockResponse(page).valid,true);
      assert.ok(JSON.stringify(page).includes("Response "+status));
      assert.doesNotMatch(JSON.stringify(page),/Other draft/);
    }
  }
});

test("a rejected Worker check leaves setup open and never saves the supplied bearer",async()=>{
  for (const outcome of ["routing","denied","incompatible"]) {
    const host=createHost({role:50,httpFetch:async()=>{
      if(outcome==="routing") throw new Error("1042");
      return Response.json({ok:true},{status:outcome==="denied"?401:200});
    }});
    const page=await submit(host,"save_connection",{workerUrl:"https://example.test",workerToken:"sample-bearer"});
    assert.ok(validateBlockResponse(page).valid);
    assert.match(JSON.stringify(page),/Could not verify the Worker/);
    assert.doesNotMatch(JSON.stringify(page),/sample-bearer/);
    assert.ok(!(await host.ctx.settings.get("connection")));
  }
});

test("a failed personal overflow copy warns while the full task reply is still available",async()=>{
  const text="T".repeat(200_000);
  const host=connectedHost({provider:testSubscription},{httpFetch:async()=>answer(text)});
  const write=host.ctx.kv.set;
  host.ctx.kv.set=async(key,value)=>{
    if(key===COPY_KEY) throw new Error("Fixture failure");
    return write(key,value);
  };
  const reply=await ask(host,"Draft");
  assert.equal((await host.ctx.kv.get(TURN_KEY)).lastUpdate,text);
  assert.match(reply.toast.message,/copy.*before/i);
  assert.ok(validateBlockResponse(reply).valid);
});

test("store-funded Send forms require the rendering editor even with the same model", async () => {
  const provider = {...testSubscription,scope:"store"};
  const host = connectedHost({provider},{httpFetch:async () => assert.fail("Stale form reached the Worker")});
  const stored = await host.ctx.settings.getVersioned("connection");
  const connection = JSON.parse(stored.value);
  connection.choices.push({...connection.choices[0],actor:"u2"});
  await host.ctx.settings.compareAndSet("connection",stored.revision,JSON.stringify(connection));
  const form = await promptButton(host);
  const second = {...host,route:input => ({...host.route(input),user:{...host.route(input).user,id:"u2"}})};
  const result = await submit(second,form,{prompt:"Example"});
  assert.equal(result.toast?.type,"error");
  assert.equal(await host.ctx.kv.get(TURN_KEY),null);
});

test("a store-funded Send form can dispatch at most once, including after the task is replaced",async()=>{
  let sends=0;
  const gate=Promise.withResolvers();
  const host=connectedHost({provider:{...testSubscription,scope:"store"}},{httpFetch:async()=>{
    if(++sends===1) await gate.promise;
    return Response.json({...await answer("Answer").json(),scope:"store"});
  }});
  const send=id=>submit(host,id,{prompt:"One draft"});
  const id=await promptButton(host);
  const next=await promptButton(host);
  const first=send(id);
  await waitUntil(()=>sends===1);
  const duplicate=await send(id);
  gate.resolve();
  await first;
  assert.equal(sends,1);
  assert.equal(duplicate.toast?.type,"error");
  assert.equal((await send(next)).toast?.type,"success");
  assert.equal((await send(id)).toast?.type,"error");
  assert.equal(sends,2);
});

test("reopen_proposal loads pending and decided proposals without a provider or side effects", async () => {
  const host = createHost();
  const proposal = {
    proposalId: "prop_reopen_1",
    model: "test/model",
    collection: "pages",
    entryId: "home",
    summary: "Tighten hero eyebrow",
    targetTool: "content:update",
    createdAt: "2026-12-28T00:00:00.000Z",
  };
  await host.ctx.kv.set("proposal_ledger", {
    version: 1,
    pending: [proposal],
    decisions: [],
  });
  const call = (action_id, value, role = 40) =>
    plugin.routes.admin.handler(
      { ...host.route({ type: "block_action", action_id, value }), user: { id: "u1", role } },
      host.ctx,
    );

  // Below Editor role is rejected.
  const denied = await call("reopen_proposal", proposal.proposalId, 10);
  assert.match(JSON.stringify(denied.blocks), /Permission denied/);

  // Works with no Worker/provider configured ($0 store AI).
  const reopened = await call("reopen_proposal", proposal.proposalId);
  assert.equal(reopened.toast?.type, "info");
  assert.match(JSON.stringify(reopened.blocks), /Tighten hero eyebrow/);
  assert.match(JSON.stringify(reopened.blocks), /does not change or publish content/);
  assert.ok(validateBlockResponse(reopened).valid);

  // Unknown ID reveals nothing.
  const missing = await call("reopen_proposal", "prop_missing");
  assert.equal(missing.toast?.type, "error");
  assert.match(missing.toast?.message ?? "", /Proposal not found/);

  // Clicking Approve works without a Worker configured ($0 store AI), and a
  // competing Reject cannot overwrite the recorded decision.
  const approved = await call("approve_proposal", proposal.proposalId);
  assert.equal(approved.toast?.type, "success");
  assert.match(approved.toast?.message ?? "", /Approval recorded/);
  assert.ok(validateBlockResponse(approved).valid);

  const rejected = await call("reject_proposal", proposal.proposalId);
  assert.equal(rejected.toast?.type, "error");
  assert.match(rejected.toast?.message ?? "", /already approved/i);

  const decided = await call("reopen_proposal", proposal.proposalId);
  assert.equal(decided.toast?.type, "info");
  assert.match(JSON.stringify(decided.blocks), /approved by u1/);
  assert.match(JSON.stringify(decided.blocks), /No content was changed/);
  assert.ok(validateBlockResponse(decided).valid);

  // Unreadable storage reports unavailable reload guidance instead of not-found.
  const brokenHost = createHost();
  const brokenKv = {
    ...brokenHost.ctx.kv,
    get: async () => { throw new Error("storage offline"); },
  };
  const unavailable = await plugin.routes.admin.handler(
    {
      ...brokenHost.route({ type: "block_action", action_id: "reopen_proposal", value: proposal.proposalId }),
      user: { id: "u1", role: 40 },
    },
    { ...brokenHost.ctx, kv: brokenKv },
  );
  assert.equal(unavailable.toast?.type, "error");
  assert.match(unavailable.toast?.message ?? "", /could not be read.*Reload/i);
  assert.doesNotMatch(JSON.stringify(unavailable.blocks), /Proposal not found/);
  assert.match(JSON.stringify(unavailable.blocks), /Approval queue unavailable/);
  assert.ok(validateBlockResponse(unavailable).valid);
});

test("personal event site uses collection-neutral copy and does not assume pages or products", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [{ slug: "events", label: "Events" }],
    initialConnection: {
      workerUrl: "https://pi-assistant.example.workers.dev",
      model: "Select a Pi model",
      workerToken: "example-token",
      workerBinding: "event-binding",
      authorityMode: "propose_with_approval",
      enabledCollections: ["events"],
    },
  });

  // Workspace prompt input must not assume a Commerce/product collection.
  const page = await admin(route({ type: "page_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(page));
  assert.doesNotMatch(JSON.stringify(page.blocks), /product collection/i);

  // Missing proposal error uses site-neutral wording.
  const missing = await admin(
    route({ type: "block_action", action_id: "reopen_proposal", value: "prop_missing" }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(missing));
  assert.equal(missing.toast?.type, "error");

  // Unconnected missing proposal banner also uses site-neutral wording.
  const bare = createHost({ role: 40, collections: [{ slug: "events", label: "Events" }] });
  const bareMissing = await admin(
    bare.route({ type: "block_action", action_id: "reopen_proposal", value: "prop_missing" }),
    bare.ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(bareMissing));
  assert.match(JSON.stringify(bareMissing.blocks), /Check the link and site/);
  assert.doesNotMatch(JSON.stringify(bareMissing.blocks), /Check the link and store/);

  // Editor panel without entry context fails closed without assuming "pages".
  const noEntry = await editorPanel(route({ type: "panel_load" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(noEntry));
  assert.match(JSON.stringify(noEntry.blocks), /Open an entry in an enabled collection to collaborate with Pi Assistant\./);
  assert.doesNotMatch(JSON.stringify(noEntry.blocks), /\bpages\b|disabled for the/i);

  // Editor panel works on an ordinary event entry and queues a review card.
  const eventPanel = await editorPanel(
    route({ type: "panel_load" }, { collection: "events", id: "summer-acoustic-night", locale: "en", version: 1 }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(eventPanel));
  assert.equal(eventPanel.blocks.some(b => b.type === "form" && b.block_id === "pi-entry-form"), true);
});

test("editor panel supports Option A approve-then-patch draft flow with stale/entry/role guards", async () => {
  let modelCalls = 0;
  const seenPrompts = [];
  const { ctx, route } = createHost({
    role: 40,
    collections: [{ slug: "events", label: "Events" }],
    initialConnection: {
      workerUrl: "https://pi-assistant.example.workers.dev",
      model: "test/local-v1",
      workerToken: "example-token",
      workerBinding: "event-binding",
      authorityMode: "propose_with_approval",
      enabledCollections: ["events"],
      choices: [{
        actor: "u1",
        model: "test/local-v1",
        provider: { scope: "personal", id: "p1", providerId: "test", authType: "api_key", label: "Test" },
      }],
    },
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenPrompts.push({ prompt: body.prompt, system: body.system });
      modelCalls++;
      return Response.json({
        ok: true,
        binding: "event-binding",
        scope: "personal",
        id: "p1",
        model: "local-v1",
        responseModel: "local-v1-simulated",
        status: "completed",
        reply: body.prompt.length === 500 ? "Concise outdoor music summary." : "Summer Acoustic Night — Courtyard Edition",
      });
    },
  });
  const entry = { collection: "events", id: "evt-1", locale: "en", version: 1 };
  const draft = (title, entryId = "evt-1", summary = "Outdoor music.") => ({ entryId, fields: { title, summary } });
  const call = (input, role = 40) =>
    editorPanel({ ...route(input, entry), ui: { surface: "content-editor-panel", locale: "en", direction: "ltr", entry }, user: { id: "u1", role } }, ctx);

  // Open propose form with valid draft snapshot.
  const form = await call({ type: "block_action", action_id: "open_propose_form", draft: draft("Summer Acoustic Night") });
  assert.doesNotThrow(() => validateBlockResponse(form));
  const proposeForm = form.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form");
  assert.ok(proposeForm);
  const submitAction = proposeForm.submit.action_id;

  // Bare unreceipted submit fails closed without calling the model.
  const bareSubmit = await call({
    type: "form_submit",
    action_id: "propose_field_change",
    values: { field: "title", proposed: "" },
    draft: draft("Summer Acoustic Night"),
  });
  assert.equal(bareSubmit.toast?.type, "error");
  assert.equal(modelCalls, 0);

  // Blank proposed text asks the connected provider (simulated) for one title change.
  const created = await call({
    type: "form_submit",
    action_id: submitAction,
    values: { field: "title", proposed: "" },
    draft: draft("Summer Acoustic Night"),
  });
  assert.doesNotThrow(() => validateBlockResponse(created));
  assert.equal(modelCalls, 1);
  assert.equal(created.patch, undefined);
  assert.equal(created.toast?.type, "success");

  // Re-submitting the same rendered form receipt is rejected without calling the model again.
  const duplicate = await call({
    type: "form_submit",
    action_id: submitAction,
    values: { field: "title", proposed: "" },
    draft: draft("Summer Acoustic Night"),
  });
  assert.equal(duplicate.toast?.type, "error");
  assert.equal(modelCalls, 1);

  // A full 500-character summary stays within the Worker's 500-char prompt limit (instructions live in system).
  const longSummary = "S".repeat(500);
  const summaryForm = await call({ type: "block_action", action_id: "open_propose_form", draft: draft("Summer Acoustic Night", "evt-1", longSummary) });
  const summaryAction = summaryForm.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form").submit.action_id;
  const summaryCreated = await call({
    type: "form_submit",
    action_id: summaryAction,
    values: { field: "summary", proposed: "" },
    draft: draft("Summer Acoustic Night", "evt-1", longSummary),
  });
  assert.equal(summaryCreated.toast?.type, "success");
  assert.equal(seenPrompts[1].prompt, longSummary);
  assert.equal(seenPrompts[1].prompt.length, 500);
  assert.match(seenPrompts[1].system, /summary/);

  // Empty subtitle sends a non-empty placeholder prompt while keeping exact before: "".
  const emptyForm = await call({ type: "block_action", action_id: "open_propose_form", draft: { entryId: "evt-1", fields: { title: "Summer Acoustic Night", subtitle: "" } } });
  const emptyAction = emptyForm.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form").submit.action_id;
  const emptyCreated = await call({
    type: "form_submit",
    action_id: emptyAction,
    values: { field: "subtitle", proposed: "" },
    draft: { entryId: "evt-1", fields: { title: "Summer Acoustic Night", subtitle: "" } },
  });
  assert.equal(emptyCreated.toast?.type, "success");
  assert.equal(seenPrompts[2].prompt, "(empty)");
  assert.equal((await ctx.kv.get("proposal_ledger")).pending.at(-1).before, "");

  // Over-500-char current summary fails cleanly before calling the model.
  const callsBeforeLong = modelCalls;
  const overForm = await call({ type: "block_action", action_id: "open_propose_form", draft: draft("Summer Acoustic Night", "evt-1", "L".repeat(501)) });
  const overAction = overForm.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form").submit.action_id;
  const overCreated = await call({
    type: "form_submit",
    action_id: overAction,
    values: { field: "summary", proposed: "" },
    draft: draft("Summer Acoustic Night", "evt-1", "L".repeat(501)),
  });
  assert.equal(overCreated.toast?.type, "error");
  assert.equal(modelCalls, callsBeforeLong);

  // Changing the editor's model in another tab invalidates an already-open proposal form before dispatch.
  const staleModelForm = await call({ type: "block_action", action_id: "open_propose_form", draft: draft("Summer Acoustic Night") });
  const staleModelAction = staleModelForm.blocks.find(b => b.type === "form" && b.block_id === "pi-propose-field-form").submit.action_id;
  const curSettings = await ctx.settings.getVersioned("connection");
  const parsedConn = JSON.parse(curSettings.value);
  parsedConn.choices[0].model = "test/other-model";
  await ctx.settings.compareAndSet("connection", curSettings.revision, JSON.stringify(parsedConn));
  const staleModelRes = await call({
    type: "form_submit",
    action_id: staleModelAction,
    values: { field: "title", proposed: "" },
    draft: draft("Summer Acoustic Night"),
  });
  assert.equal(staleModelRes.toast?.type, "error");
  assert.equal(modelCalls, callsBeforeLong);
  // Restore original model for remaining assertions in this test.
  const restoredSettings = await ctx.settings.getVersioned("connection");
  parsedConn.choices[0].model = "test/local-v1";
  await ctx.settings.compareAndSet("connection", restoredSettings.revision, JSON.stringify(parsedConn));

  const ledger = await ctx.kv.get("proposal_ledger");
  const propId = ledger.pending[0].proposalId;
  assert.equal(ledger.pending[0].field, "title");
  assert.equal(ledger.pending[0].before, "Summer Acoustic Night");
  assert.equal(ledger.pending[0].after, "Summer Acoustic Night — Courtyard Edition");

  // Approve alone never emits a patch.
  const approved = await call({ type: "block_action", action_id: "approve_entry_proposal", value: propId });
  assert.doesNotThrow(() => validateBlockResponse(approved));
  assert.equal(approved.patch, undefined);
  assert.equal(approved.toast?.type, "success");

  // Revoked role refused.
  const revoked = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night") }, 10);
  assert.equal(revoked.patch, undefined);
  assert.match(JSON.stringify(revoked.blocks), /Permission denied/);

  // Wrong entry draft refused.
  const wrongEntry = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night", "other") });
  assert.equal(wrongEntry.patch, undefined);
  assert.equal(wrongEntry.toast?.type, "error");

  // Stale draft refused fail-closed.
  const stale = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Edited Title") });
  assert.equal(stale.patch, undefined);
  assert.equal(stale.toast?.type, "error");
  assert.match(stale.toast?.message ?? "", /changed after/i);

  // Matching draft emits editor-draft-patch strictly for title.
  const applied = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night") });
  assert.doesNotThrow(() => validateBlockResponse(applied));
  assert.deepEqual(applied.patch, {
    type: "editor-draft-patch",
    operations: [{ op: "set", field: "title", value: "Summer Acoustic Night — Courtyard Edition" }],
  });

  // Already-applied draft is idempotent with no duplicate patch.
  const again = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night — Courtyard Edition") });
  assert.equal(again.patch, undefined);
  assert.equal(again.toast?.type, "info");

  // French locale MUST NOT see or apply an English-approved proposal even when before text matches.
  const frEntry = { collection: "events", id: "evt-1", locale: "fr", version: 1 };
  const callFr = (input) =>
    editorPanel({ ...route(input, frEntry), ui: { surface: "content-editor-panel", locale: "fr", direction: "ltr", entry: frEntry }, user: { id: "u1", role: 40 } }, ctx);
  const frPanel = await callFr({ type: "panel_load" });
  assert.doesNotMatch(JSON.stringify(frPanel.blocks), /apply_entry_proposal/);
  const frApply = await callFr({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night") });
  assert.equal(frApply.patch, undefined);
  assert.equal(frApply.toast?.type, "error");

  // Switching site authority back to read_only blocks propose and apply fail-closed.
  const savedConn = await ctx.settings.getVersioned("connection");
  await ctx.settings.compareAndSet("connection", savedConn.revision, JSON.stringify({ ...JSON.parse(savedConn.value), authorityMode: "read_only" }));
  const roOpen = await call({ type: "block_action", action_id: "open_propose_form", draft: draft("Summer Acoustic Night") });
  assert.equal(roOpen.toast?.type, "error");
  const roApply = await call({ type: "block_action", action_id: "apply_entry_proposal", value: propId, draft: draft("Summer Acoustic Night") });
  assert.equal(roApply.patch, undefined);
  assert.equal(roApply.toast?.type, "error");
  const roLoad = await call({ type: "panel_load" });
  assert.doesNotMatch(JSON.stringify(roLoad.blocks), /open_propose_form|apply_entry_proposal/);
});

test("editor panel bounds 100 pending proposals within Block Kit limit and preserves pre-upgrade data", async () => {
  const { ctx, route } = createHost({
    role: 40,
    collections: [{ slug: "case_studies", label: "Case Studies" }],
    initialConnection: {
      workerUrl: "https://pi-assistant.example.workers.dev",
      model: "Select a Pi model",
      workerToken: "example-token",
      workerBinding: "compat-binding",
      authorityMode: "propose_with_approval",
      enabledCollections: ["case_studies"],
    },
  });
  const pending = Array.from({ length: 100 }, (_, i) => ({
    proposalId: `prop_bulk_${i}`,
    model: "test/model",
    collection: "case_studies",
    entryId: "cs-1",
    locale: "en",
    field: "title",
    before: "Before title",
    after: `After title ${i}`,
    summary: `Bulk ${i}`,
    targetTool: "editor:draft_patch",
    createdAt: "2026-12-28T00:00:00.000Z",
  }));
  await ctx.kv.set("proposal_ledger", { version: 1, pending, decisions: [] });
  const entry = { collection: "case_studies", id: "cs-1", locale: "en", version: 1 };
  const panel = await editorPanel(
    { ...route({ type: "panel_load" }, entry), ui: { surface: "content-editor-panel", locale: "en", direction: "ltr", entry }, user: { id: "u1", role: 40 } },
    ctx,
  );
  assert.equal(validateBlockResponse(panel).valid, true);
  assert.match(JSON.stringify(panel.blocks), /Showing 20 of 100 proposals/);

  // Pre-upgrade proposal without field/before/after/locale still loads in workspace and cannot be applied as a draft patch.
  await ctx.kv.set("proposal_ledger", {
    version: 1,
    pending: [],
    decisions: [{
      proposal: {
        proposalId: "prop_legacy_1",
        model: "test/model",
        collection: "case_studies",
        entryId: "cs-1",
        summary: "Legacy review item",
        targetTool: "content:collaborate",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      decision: "approved",
      decidedAt: "2026-12-02T00:00:00.000Z",
      reviewerId: "u1",
    }],
  });
  const workspace = await admin(route({ type: "page_load" }), ctx);
  assert.equal(validateBlockResponse(workspace).valid, true);
  assert.match(JSON.stringify(workspace.blocks), /Legacy review item/);
  const legacyApply = await editorPanel(
    { ...route({ type: "block_action", action_id: "apply_entry_proposal", value: "prop_legacy_1", draft: { entryId: "cs-1", fields: { title: "Before" } } }, entry), ui: { surface: "content-editor-panel", locale: "en", direction: "ltr", entry }, user: { id: "u1", role: 40 } },
    ctx,
  );
  assert.equal(legacyApply.patch, undefined);
  assert.equal(legacyApply.toast?.type, "error");
});

test("first setup auto-enables discovered collections and personal sign-in auto-selects a default model", async () => {
  const { ctx, route } = createHost({
    role: 50,
    collections: [
      { slug: "events", label: "Events" },
      { slug: "posts", label: "Posts" },
    ],
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        revision: "rev-1",
        providers: [{ id: "test", name: "Test Provider", key: true }],
        active: { id: "g1", providerId: "test", label: "Test Provider", authType: "api_key", models: ["default-chat", "alt-chat"] },
      });
    },
  });

  // Save Worker connection without specifying enabledCollections -> auto-enables all discovered collections.
  const saved = await admin(
    route({
      type: "form_submit",
      action_id: "save_connection",
      values: { workerUrl: "https://pi.example.workers.dev", workerToken: "tok-123", authorityMode: "propose_with_approval" },
    }),
    ctx,
  );
  assert.doesNotThrow(() => validateBlockResponse(saved));
  assert.equal(saved.toast?.type, "success");
  const connAfterSave = JSON.parse(await ctx.settings.get("connection"));
  assert.deepEqual(connAfterSave.enabledCollections, ["events", "posts"]);

  // Opening personal providers auto-selects first model from active personal grant.
  const personal = await admin(route({ type: "block_action", action_id: "pi_list" }), ctx);
  assert.doesNotThrow(() => validateBlockResponse(personal));
  const connAfterList = JSON.parse(await ctx.settings.get("connection"));
  assert.equal(connAfterList.choices[0].model, "test/default-chat");
  assert.equal(connAfterList.choices[0].provider.scope, "personal");

  // Store scope must NOT auto-select a model (explicit opt-in required for shared billing).
  const storeHost = createHost({
    role: 50,
    collections: [{ slug: "events", label: "Events" }],
    initialConnection: {
      workerUrl: "https://pi.example.workers.dev",
      model: "Select a Pi model",
      workerToken: "tok-123",
      workerBinding: "b1",
      authorityMode: "propose_with_approval",
      enabledCollections: ["events"],
    },
    httpFetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      return Response.json({
        ok: true,
        binding: body.binding,
        scope: body.scope,
        revision: "rev-1",
        providers: [{ id: "test", name: "Test Provider", key: true }],
        active: { id: "s1", providerId: "test", label: "Test Provider", authType: "api_key", models: ["default-chat"] },
      });
    },
  });
  await admin(storeHost.route({ type: "block_action", action_id: "pi_store_list" }), storeHost.ctx);
  const storeConn = JSON.parse(await storeHost.ctx.settings.get("connection"));
  assert.equal(storeConn.choices?.length ?? 0, 0);
});
