import assert from "node:assert/strict";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import plugin from "../dist/plugin.mjs";
import { createHost } from "./host.mjs";

const admin = plugin.routes.admin.handler;
const LIST = "r_gshdrqaldna3r7sn__dinkus_catalog_list";

/** A connected page whose Worker answers `/pi` with `turn` and `/conversations` with `tools`. */
function page({ role = 50, turn = {}, tools } = {}) {
  const sent = [];
  const host = createHost({
    role,
    initialConnection: {
      workerUrl: "https://pi.example.workers.dev", model: "anthropic/fixture", workerToken: "example",
      workerBinding: "site-lookups-binding", authorityMode: "read_only", enabledCollections: ["pages"],
      choices: [{ actor: "u1", model: "anthropic/fixture",
        provider: { scope: "personal", id: "current", providerId: "anthropic", label: "Anthropic", authType: "api_key" } }],
    },
    httpFetch: async (url, init) => {
      const body = JSON.parse(init.body);
      sent.push({ path: new URL(url).pathname, body });
      return tools && body.action === "discover_tools" ? tools() : Response.json({
        ok: true, scope: "personal", binding: body.binding, id: body.id, model: body.model, status: "completed", reply: "An answer.", ...turn,
      });
    },
  });
  const call = async input => {
    const response = await admin(host.route(input), host.ctx);
    assert.equal(validateBlockResponse(response).valid, true, JSON.stringify(validateBlockResponse(response)));
    return response;
  };
  return { ...host, sent, call, async ask(prompt = "What is on sale?") {
    const form = JSON.stringify(await call({ type: "page_load" })).match(/"(ask_agent_[^"]+)"/)[1];
    return call({ type: "form_submit", action_id: form, values: { prompt } });
  } };
}

test("an administrator's question asks for lookups in the one request it already sent, and names what was looked up", async () => {
  const host = page({ turn: { lookups: { status: "used", tools: [
    { tool: LIST, status: "ok" }, { tool: LIST, status: "ok" }, { tool: "dinkus-coupons__coupons_list", status: "busy" },
  ] } } });
  const answered = JSON.stringify(await host.ask());
  assert.equal(host.sent.length, 1);
  assert.equal(host.sent[0].path, "/pi");
  const { siteLookups } = host.sent[0].body;
  assert.equal(siteLookups.siteScope, "https://site.example.test");
  assert.match(siteLookups.requestId, /^turn_[A-Za-z0-9_-]{22}$/);
  assert.match(answered, /An answer\./);
  assert.match(answered, /Looked up on this site: dinkus catalog list\. The site was busy/);
  // The note belongs to the saved task, so it survives a reload.
  assert.match(JSON.stringify(await host.call({ type: "page_load" })), /Looked up on this site: dinkus catalog list/);
});

test("without lookups the answer still arrives, with the reason in plain words", async () => {
  for (const [lookups, expected] of [
    [{ status: "not_connected" }, /Worker is not connected to this site/],
    [{ status: "none_allowed" }, /has not allowed Pi any read-only tools/],
    [{ status: "busy" }, /site is busy\. Try again shortly/],
    [{ status: "unavailable" }, /could not reach this site’s tools/],
    [{ status: "used", tools: [] }, /Answered without looking anything up\./],
    // A Worker from before this change ignores the request and answers as it always did.
    [undefined, /Worker needs an update/],
    [{ status: "<script>", tools: [{ tool: "<b>", status: "ok" }] }, /Worker needs an update/],
  ]) {
    const answered = JSON.stringify(await page({ turn: { lookups } }).ask());
    assert.match(answered, /An answer\./);
    assert.match(answered, expected);
  }
});

test("an Editor's question never asks for lookups, and the page says who can", async () => {
  const host = page({ role: 40 });
  const answered = JSON.stringify(await host.ask());
  assert.equal("siteLookups" in host.sent[0].body, false);
  assert.match(answered, /Only Administrators can have it look things up/);
  assert.doesNotMatch(answered, /check_lookups|Answered without/);
  await host.call({ type: "block_action", action_id: "check_lookups" });
  assert.equal(host.sent.length, 1);
});

test("an administrator can check what Pi can look up without sending a prompt", async () => {
  const tool = (name, effect, executable) => ({ name, effect, executable });
  for (const [answer, expected] of [
    [() => Response.json({ ok: true, configured: true, discoveredTools: [
      tool(LIST, "read", true), tool("shop__draft", "suggest", true), tool("shop__buy", "unknown", false) ] }), /Pi can look up: dinkus catalog list\./],
    [() => Response.json({ ok: true, configured: true, discoveredTools: [tool("shop__buy", "unknown", false)] }), /has not allowed Pi/],
    [() => Response.json({ ok: true, configured: false, discoveredTools: [] }), /not connected to this site/],
    [() => Response.json({ ok: false, error: "STORE_BUSY" }, { status: 503 }), /site is busy/],
    [() => Response.json({ ok: false, error: "DISCOVERY_FAILED" }, { status: 502 }), /could not reach this site’s tools/],
    [() => Response.json({ ok: false }, { status: 404 }), /needs an update/],
    [() => { throw new Error("private network detail"); }, /Could not reach the Pi Worker/],
  ]) {
    const host = page({ tools: answer });
    const checked = JSON.stringify(await host.call({ type: "block_action", action_id: "check_lookups" }));
    assert.match(checked, expected);
    assert.doesNotMatch(checked, /private network detail|shop draft/);
    assert.deepEqual(host.sent.map(s => [s.path, s.body.action]), [["/conversations", "discover_tools"]]);
  }
});

test("running out of time during lookups is a clear failure, not an uncertain one", async () => {
  const answered = JSON.stringify(await page({ turn: { status: "failed", reason: "lookupTimeout", reply: undefined } }).ask());
  assert.match(answered, /ran out of time while looking things up/);
  assert.doesNotMatch(answered, /confirm whether this finished/);
});
