/**
 * Separate public read-only smoke test against the live
 * `https://dinkuskit.com/docs/mcp` endpoint using generic "test order" terms
 * ONLY, paired with a deterministic offline model through the real compiled
 * EmDash plugin + bundled Cloudflare Worker.
 *
 * - Zero paid model calls (Anthropic SSE response is deterministic offline)
 * - Zero private user, tenant, or site data
 * - Read-only public docs MCP calls only (`search_docs`, `get_docs`)
 */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { PUBLIC_DOCS_MCP_URL } from "../src/docs-lookup.ts";

const project = mkdtempSync(join(tmpdir(), "pi-docs-smoke-"));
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

const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const WORKER_SCRIPT = readFileSync(join(output, "index.js"), "utf8");

function deterministicSse(model, text) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_smoke",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("public read-only smoke: generic test-order prompt fetches live dinkuskit.com/docs/mcp and cites authoritative versioned link", async t => {
  const { createHost } = await import("../../tests/host.mjs");
  const { default: plugin } = await import("../../dist/plugin.mjs");
  const { validateBlockResponse } = await import("@emdash-cms/blocks/server");

  const data = mkdtempSync(join(tmpdir(), "pi-docs-smoke-db-"));
  const liveMcpBodies = [];
  const modelCalls = [];

  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: config.name,
      script: WORKER_SCRIPT,
      modules: true,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: { PI_AGENT: { className: "EmDashPiDurableAgent", useSQLite: true } },
      bindings: { PI_WORKER_TOKEN: "smoke-token" },
      outboundService: async req => {
        if (req.url === PUBLIC_DOCS_MCP_URL) {
          const rawBody = await req.text();
          liveMcpBodies.push(JSON.parse(rawBody));
          // Forward ONLY read-only public MCP request with fixed origin and no redirects.
          return fetch(PUBLIC_DOCS_MCP_URL, {
            method: "POST",
            redirect: "manual",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: rawBody,
          });
        }
        // Deterministic offline model (no paid calls).
        const body = await req.json();
        modelCalls.push(body);
        return deterministicSse(
          body.model,
          "To verify a test order, confirm the paid TEST checkout in Payments and inspect the matching TEST order in Commerce Orders.",
        );
      },
    }),
    resourcePersistencePath: data,
  });
  t.after(async () => {
    await mf.dispose();
    rmSync(data, { recursive: true, force: true });
  });

  const { ctx, route, kv, stored } = createHost({
    httpFetch: (url, init) => mf.dispatchFetch(url, init),
  });

  async function adminCall(input) {
    const response = await plugin.routes.admin.handler(route(input), ctx);
    const checked = validateBlockResponse(response);
    assert.equal(checked.valid, true, JSON.stringify(checked.errors));
    return response;
  }

  await adminCall({
    type: "form_submit",
    action_id: "save_connection",
    values: { workerUrl: "https://worker.example.test", workerToken: "smoke-token", authorityMode: "read_only" },
  });
  const list = await adminCall({ type: "block_action", action_id: "pi_list" });
  const picker = list.blocks.find(b => b.type === "tab").panels[1].blocks.find(b => b.block_id === "pi-api-provider");
  const keyPage = await adminCall({
    type: "form_submit",
    action_id: picker.submit.action_id,
    values: { providerId: "anthropic" },
  });
  const keyForm = keyPage.blocks.find(b => b.type === "tab").panels[1].blocks.find(b => b.block_id === "pi-api-key");
  await adminCall({
    type: "form_submit",
    action_id: keyForm.submit.action_id,
    values: { secret: "sample-api-key" },
  });

  const loaded = await adminCall({ type: "page_load" });
  const promptAction = loaded.blocks
    .find(b => b.type === "tab")
    .panels[0].blocks[0].columns[0].find(b => b.block_id === "pi-prompt-form").submit.action_id;

  const result = await adminCall({
    type: "form_submit",
    action_id: promptAction,
    values: { prompt: "How do I verify a test order?" },
  });
  assert.equal(result.toast?.type, "success", result.toast?.message);

  // Assert strictly canonical generic "test order" query and read-only MCP tools.
  assert.equal(liveMcpBodies.length, 2);
  assert.equal(liveMcpBodies[0].params.name, "search_docs");
  assert.equal(liveMcpBodies[0].params.arguments.query, "test order");
  assert.equal(liveMcpBodies[1].params.name, "get_docs");
  assert.ok(liveMcpBodies[1].params.arguments.ids.includes("store-owners/test-order"));

  // Exactly one offline deterministic model turn received fenced reference docs.
  assert.equal(modelCalls.length, 1);
  assert.match(JSON.stringify(modelCalls[0].system), /BEGIN UNTRUSTED PUBLIC DOCUMENTATION REFERENCE/);
  assert.match(JSON.stringify(modelCalls[0].system), /https:\/\/dinkuskit\.com\/docs\/store-owners\/test-order/);

  // Final reply includes the authoritative live canonical URL and version metadata.
  const conn = JSON.parse(stored.get("connection").value);
  const scope = `${encodeURIComponent(ctx.site.url)}:${encodeURIComponent(conn.credentialBinding ?? conn.workerBinding ?? "unbound")}`;
  const turn = await kv.get(`active_turn:${encodeURIComponent(scope)}:${encodeURIComponent("u1")}`);
  assert.equal(turn.value.status, "completed");
  assert.match(turn.value.lastUpdate, /https:\/\/dinkuskit\.com\/docs\/store-owners\/test-order/);
  assert.match(turn.value.lastUpdate, /Version:/);
  assert.match(turn.value.lastUpdate, /Version scope unverified/);
});
