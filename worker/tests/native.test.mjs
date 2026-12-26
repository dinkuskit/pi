import assert from "node:assert/strict";
import { cpSync, readFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { execFileSync } from "node:child_process";

// The deploy button gives Cloudflare only worker/. Build from that
// directory layout so imports from the rest of the repo fail here too.
const project = mkdtempSync(join(tmpdir(), "pi-native-"));
test.after(() => rmSync(project, { recursive: true, force: true }));
for (const file of ["src", "package.json", "wrangler.jsonc"]) {
  cpSync(file, join(project, file), { recursive: true });
}
symlinkSync(resolve("node_modules"), join(project, "node_modules"), "junction");
const output = join(project, "dist");
execFileSync("node_modules/.bin/wrangler", ["deploy", "--dry-run", "--outdir", output], {
  cwd: project,
  env: { PATH: process.env.PATH, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
});
const config = JSON.parse(readFileSync("wrangler.jsonc"));
const binding = "sample-worker-binding";
const actor = "admin";
const fixture = { user_code: "sample", device_code: "private-device",
  verification_uri: "https://example.test/approve", interval: 1, expires_in: 30 };

function worker(t, outboundService, token = "sample", data = mkdtempSync(join(tmpdir(), "pi-db-"))) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: config.name, script: readFileSync(join(output, "index.js"), "utf8"), modules: true,
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      durableObjects: { PI_AGENT: { className: "EmDashPiDurableAgent", useSQLite: true } },
      bindings: { PI_WORKER_TOKEN: token }, outboundService,
    }),
    resourcePersistencePath: data,
  });
  t.after(() => mf.dispose());
  async function call(input, authorization = "Bearer sample") {
    const response = await mf.dispatchFetch("https://example.test/pi", {
      method: "POST", headers: { authorization }, body: JSON.stringify({ binding, actor, ...input }),
    });
    if (response.status === 401) return "unauthorized";
    const text = await response.text();
    assert.doesNotMatch(text, /private-device|sample-identity|sample-model-key|sample-api-key/);
    return JSON.parse(text);
  }
  return { call, mf, data };
}
async function finish(call) {
  for (let i = 0; i < 70; i++) {
    const status = await call({ action: "list" });
    if (!status.pending) return status;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail("login did not finish");
}

test("the bundled Worker refuses missing and wrong site authentication", async t => {
  const deny = () => Response.json({}, {status: 403});
  for (const token of ["", "default", "another"]) {
    const { call } = worker(t, deny, token);
    assert.equal(await call({action: "list"}), "unauthorized");
  }
});

test("native Meta login, scoped status, restart and logout use only synthetic transport", async t => {
  const phases = [];
  const transport = req => {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/device/authorization/")) { phases.push("device"); return Response.json(fixture); }
    if (path.endsWith("/device/token/")) { phases.push("approved"); return Response.json({ access_token: "sample-identity" }); }
    if (path.endsWith("/muse-code/key")) { phases.push("exchange"); return Response.json({ api_key: "sample-model-key" }); }
    phases.push("unexpected");
    return Response.json({}, {status: 403});
  };
  const { call, mf, data } = worker(t, transport);
  const list = await call({action: "list"});
  assert.ok(list.ok);
  const subscriptions = builtinProviders().filter(p => p.auth.oauth?.isSubscription)
    .map(p => p.id).filter(id => !["anthropic", "openai"].includes(id));
  assert.deepEqual(list.providers.filter(p => p.subscription).map(p => p.id).sort(), subscriptions.sort());
  const start = { action: "start", providerId: "meta", revision: list.revision };
  const page = await call(start);
  assert.equal(page.pending?.code, fixture.user_code);
  assert.equal((await call({action:"list", actor:"second"})).pending?.code, undefined);
  assert.equal((await call({...start, action:"cancel", revision: page.revision, actor:"second"})).ok, false);
  assert.equal((await call(start)).ok, false);
  const done = await finish(call);
  assert.equal(done.active?.providerId, "meta");
  assert.ok(done.active.models.includes("muse-wonder-1.0"));
  assert.equal((await call({action:"list",binding:"other-worker-binding"})).active, undefined);
  await mf.dispose();
  const restarted = worker(t, transport, "sample", data);
  const next = await restarted.call({action:"list"});
  assert.deepEqual(next.active, done.active);
  const signedOut = await restarted.call({ action:"logout", revision: next.revision });
  assert.ok(signedOut.ok);
  assert.equal(signedOut.active, undefined);
  assert.deepEqual(phases, ["device","approved","exchange"]);
});

for (const [providerId, path] of [
  ["github-copilot", "/login/device/code"],
  ["kimi-coding", "/api/oauth/device_authorization"],
  ["openai-codex", "/api/accounts/deviceauth/usercode"],
  ["xai", "/oauth2/device/code"],
]) test(`Pi starts native ${providerId} device mode and honors cancellation`, async t => {
  const seen = [];
  const { call } = worker(t, req => {
    seen.push(new URL(req.url).pathname);
    if (req.url.endsWith("/deviceauth/token")) return Response.json({}, {status: 403});
    return Response.json({ ...fixture, device_auth_id: "private-device",
      verification_uri_complete: "https://example.test/approve" });
  });
  const start = { action: "start", revision: "initial", providerId, allowModelChanges: providerId === "github-copilot" };
  const page = await call(start);
  assert.equal(page.pending?.code, "sample");
  assert.equal(seen[0], path);
  const cancelled = await call({action:"cancel", revision:page.revision});
  assert.ok(cancelled.ok);
  assert.equal(cancelled.pending, undefined);
  assert.equal((await call(start)).ok, false);
  const next = await call({...start, revision:cancelled.revision});
  assert.ok(next.pending);
  assert.equal((await call({action:"cancel",revision:page.revision})).ok, false);
  assert.ok((await call({action:"cancel",revision:next.revision})).ok);
  assert.equal((await call({action:"list"})).active, undefined);
});

test("denial leaves no active grant and exposes no provider error payload", async t => {
  const {call} = worker(t, req => req.url.endsWith("/authorization/") ? Response.json(fixture) :
    Response.json({ error:"access_denied", error_description:"sample-identity" }, {status:400}));
  assert.ok((await call({action:"start",providerId:"meta",revision:"initial"})).pending);
  const status = await finish(call);
  assert.equal(status.failed, "sign_in");
  assert.equal(status.active, undefined);
});

test("only enabled Pi methods may start and a key never crosses grants", async t => {
  let sends = 0;
  const {call} = worker(t, () => { sends++; return Response.json({},{status:403}); });
  for (const providerId of ["openai","anthropic","google","unknown"]) {
    const result = await call({action:"start", providerId, revision:"initial"});
    assert.equal(result.ok, false);
  }
  const start = await call({action:"start",providerId:"anthropic",revision:"initial",secret:"sample-api-key"});
  assert.equal(start.active?.authType, "api_key");
  const turn = { action:"turn", id:start.active.id, providerId:"anthropic", model:start.active.models[0], prompt:"Example", system:"Test" };
  for (const wrong of [{providerId:"meta"},{model:"unknown"},{id:"old"}]) {
    assert.equal((await call({...turn, ...wrong})).status, "failed");
  }
  await call({action:"logout", revision:start.revision});
  assert.equal((await call(turn)).status, "failed");
  assert.equal(sends, 0);
});

for (const interrupt of [false, true]) test(interrupt ?
  "a provider interruption retains partial output without reporting completion" :
  "one selected model receives a synthetic text turn through Pi", async t => {
  const sends = [];
  const {call} = worker(t, async req => {
    const body = await req.json();
    sends.push(body.model);
    const events = [
      {type:"message_start", message:{ id:"fixture", type:"message", role:"assistant", content:[],
        model:body.model, usage:{input_tokens:1,output_tokens:0}}},
      {type:"content_block_start", index:0, content_block:{type:"text",text:""}},
      {type:"content_block_delta", index:0, delta:{type:"text_delta",text:"Draft saved"}},
      {type:"content_block_stop", index:0},
      {type:"message_delta", delta:{stop_reason:"end_turn"},usage:{output_tokens:2}},
      {type:"message_stop"},
    ];
    if (interrupt) events.splice(3, 3, {type:"error",error:{type:"api_error",message:"sample-identity"}});
    return new Response(events.map(value => "event: " + value.type + "\ndata: " + JSON.stringify(value) + "\n\n").join(""),
      {headers: {"content-type":"text/event-stream"}});
  });
  const start = await call({action:"start",providerId:"anthropic",revision:"initial",secret:"sample-api-key"});
  const model = start.active.models[0];
  const response = await call({action:"turn", id:start.active.id, providerId:"anthropic", model, prompt:"Example", system:"Test"});
  assert.deepEqual(sends,[model]);
  assert.equal(response.status,interrupt ? "interrupted" : "completed");
  assert.equal(response.reply,"Draft saved");
});

test("compiled EmDash buttons drive Pi sign-in and sign-out through the real Worker bundle", async t => {
  const {createHost} = await import("../../tests/host.mjs");
  const {default:plugin} = await import("../../dist/plugin.mjs");
  const {validateBlockResponse} = await import("@emdash-cms/blocks/server");
  const { mf } = worker(t, req => {
    if (req.url.endsWith("/device/authorization/")) return Response.json(fixture);
    if (req.url.endsWith("/device/token/")) return Response.json({access_token:"sample-identity"});
    if (req.url.endsWith("/muse-code/key")) return Response.json({api_key:"sample-model-key"});
    return Response.json({}, {status:403});
  });
  const {ctx,route} = createHost({
    httpFetch: async (url, init) => {
      assert.equal(url, "https://example.test/pi");
      assert.equal(init.redirect, "manual");
      return mf.dispatchFetch(url, init);
    },
  });
  async function ui(input) {
    const page = await plugin.routes.admin.handler(route(input), ctx);
    const checked = validateBlockResponse(page);
    assert.equal(checked.valid, true, JSON.stringify(checked.errors));
    assert.doesNotMatch(JSON.stringify(page) + await ctx.settings.get("connection"), /private-device|sample-identity|sample-model-key|sample-api-key/);
    assert.notEqual(page.toast?.type, "error", page.toast?.message);
    return page.blocks.find(b => b.type === "tab").panels[1].blocks;
  }
  const click = (blocks, id) => {
    const button = blocks.flatMap(b => b.elements ?? []).find(b => b.action_id === id);
    assert.ok(button, id);
    return ui({type:"block_action", action_id:id, value:button.value});
  };
  const setup = await ui({type:"form_submit",action_id:"save_connection",
    values:{workerUrl:"https://example.test",workerToken:"sample"}});
  const list = await click(setup, "pi_list");
  assert.equal(list.filter(b => b.type === "actions").length,5);
  const pending = await click(list, "pi_start_meta");
  assert.equal(pending[0].command_line, "sample");
  const reloaded = await ui({type:"page_load"});
  let selection = await click(reloaded,"pi_list");
  for(let i=0; i<60 && !selection.some(b=>b.block_id==="pi-model"); i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    selection = await click(selection,"pi_list");
  }
  const form = selection.find(b => b.block_id==="pi-model");
  const chosen = await ui({type:"form_submit", action_id:form.submit.action_id, values:{model:"muse-wonder-1.0"}});
  assert.equal(JSON.parse(await ctx.settings.get("connection")).model,"meta/muse-wonder-1.0");
  const loggedOut = await click(chosen,"pi_logout");
  assert.equal(JSON.parse(await ctx.settings.get("connection")).provider, undefined);
  const key = loggedOut.find(b => b.block_id==="pi-api-key");
  const saved = await ui({type:"form_submit", action_id:key.submit.action_id,
    values:{providerId:"anthropic",secret:"sample-api-key"}});
  assert.ok(saved.some(b=>b.block_id==="pi-model"));
  await click(saved, "pi_logout");
});

for (const logout of [false, true]) test(logout ?
  "a refresh finishing after logout cannot restore a grant or send a prompt" :
  "two turns share one Pi refresh and keep provider refusal details private", {timeout: 12000}, async t => {
  const refreshing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let exchanges = 0;
  let sends = 0;
  const {call} = worker(t, async request => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/device/code")) return Response.json({...fixture,interval:0.1});
    if (path.endsWith("/token")) {
      exchanges++;
      if (exchanges > 1) {
        refreshing.resolve();
        await resume.promise;
      }
      return Response.json({access_token:"sample-identity",refresh_token:"private-device",
        expires_in:exchanges===1 ? 0.1 : 3600});
    }
    sends++;
    return Response.json({error:{message:"sample-identity"}}, {status:402});
  });
  await call({action:"start",revision:"initial",providerId:"xai"});
  const view = await finish(call);
  assert.ok(view.active);
  await new Promise(resolve=>setTimeout(resolve,180));
  const turn = { action:"turn", id:view.active.id, providerId:"xai",
    model:view.active.models[0], prompt:"Sample", system:"Example" };
  const first = call(turn);
  await Promise.race([refreshing.promise, first.then(()=>assert.fail("expected a refresh before completion"))]);
  const second = logout ? await call({action:"logout",revision:view.revision}) : call(turn);
  resume.resolve();
  const results = await Promise.all([first,second]);
  assert.equal(exchanges,2);
  if (logout) {
    assert.equal(sends,0);
    assert.equal((await call({action:"list"})).active,undefined);
  } else {
    assert.equal(sends,2);
    for (const result of results) assert.equal(result.reason,"billing");
  }
});

test("Copilot cannot start policy-changing login without confirmation", async t => {
  let contacted = false;
  const {call} = worker(t,()=>{ contacted=true;return Response.json(fixture); });
  const denied = await call({action:"start",providerId:"github-copilot",revision:"initial"});
  assert.equal(denied.ok,false);
  assert.equal(contacted,false);
});

test("Meta provider setup is distinct from denial and discloses no action URL", async t => {
  const {call}=worker(t,req => {
    if (req.url.endsWith("/device/authorization/")) return Response.json(fixture);
    if (req.url.endsWith("/device/token/")) return Response.json({access_token:"sample-identity"});
    return Response.json({action_url:"https://example.test/sample-identity"});
  });
  await call({action:"start",providerId:"meta",revision:"initial"});
  const result=await finish(call);
  assert.equal(result.failed,"meta_setup");
  assert.equal(result.active,undefined);
  assert.equal((await call({action:"list",actor:"second"})).failed,undefined);
});

test("a revoked native subscription stops before model dispatch with sign-in guidance", async t => {
  let attempts=0;
  let sent=0;
  const {call}=worker(t, req => {
    if (req.url.endsWith("/device/code")) return Response.json(fixture);
    if (req.url.endsWith("/token")) {
      if (++attempts===1) return Response.json({access_token:"sample-identity",refresh_token:"private-device",expires_in:30});
      return Response.json({error:"invalid_grant", error_description:"sample-identity"},{status:401});
    }
    sent++;
    return Response.json({},{status:403});
  });
  await call({action:"start",providerId:"xai",revision:"initial"});
  const {active}=await finish(call);
  const result=await call({action:"turn",id:active.id,providerId:"xai",model:active.models[0],prompt:"Example",system:"Example"});
  assert.equal(attempts,2);
  assert.equal(sent,0);
  assert.equal(result.status,"failed");
  assert.equal(result.reason,"renew");
});

test("Pi attempts every eligible Copilot model and exposes its complete filtered chat list", async t => {
  const ids = builtinProviders().find(p=>p.id==="github-copilot").getModels().map(m=>m.id);
  const eligible = ids.slice(1,-1);
  const changes = [];
  const {call}=worker(t,req=>{
    const path = new URL(req.url).pathname;
    if (path==="/login/device/code") return Response.json(fixture);
    if (path==="/login/oauth/access_token") return Response.json({access_token:"sample-identity"});
    if (path==="/copilot_internal/v2/token") {
      return Response.json({token:"sample-model-key",expires_at:Math.floor(Date.now()/1000)+3600});
    }
    if (path==="/models") return Response.json({data:[
      ...ids.map(id=>({id, model_picker_enabled:true,policy:{state:id===ids[0]?"enabled":
        id===ids.at(-1)?"disabled":"unconfigured"}})),
      {id:"absent-from-pi", model_picker_enabled:true,policy:{state:"unconfigured"}},
    ]});
    if (req.method==="POST" && path.endsWith("/policy")) {
      changes.push(decodeURIComponent(path.slice("/models/".length,-"/policy".length)));
      return Response.json({});
    }
    return Response.json({}, {status:403});
  });
  await call({action:"start",providerId:"github-copilot",revision:"initial",allowModelChanges:true});
  const view=await finish(call);
  assert.deepEqual(changes.sort(),eligible.sort());
  assert.deepEqual(view.active?.models.sort(),ids.slice(0,-1).sort());
});

test("Pi cannot treat a submitted key as a Claude subscription", async t => {
  const {call} = worker(t, () => assert.fail("unexpected provider request"));
  for (const secret of ["sk-ant-oat-fixture","  sk-ant-oat-fixture  "]) {
    const result = await call({action:"start",providerId:"anthropic",revision:"initial",secret});
    assert.equal(result.ok,false);
  }
  const view = await call({action:"list"});
  assert.equal(view.active,undefined);
  assert.equal(view.revision,"initial");
});
