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

function worker(t, outboundService, token = "sample", data = mkdtempSync(join(tmpdir(), "pi-db-")), settings = {}) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      name: config.name, script: readFileSync(join(output, "index.js"), "utf8"), modules: true,
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      durableObjects: { PI_AGENT: { className: "EmDashPiDurableAgent", useSQLite: true } },
      bindings: { PI_WORKER_TOKEN: token, ...settings }, outboundService,
    }),
    resourcePersistencePath: data,
  });
  t.after(() => mf.dispose());
  async function call(input, authorization = "Bearer sample") {
    const response = await mf.dispatchFetch("https://example.test/pi", {
      method: "POST", headers: { authorization }, body: JSON.stringify({ binding, actor, scope:"personal", ...input }),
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

test("the bundled Worker checks the site bearer before health and retired routes", async t => {
  const { mf } = worker(t, () => assert.fail("no provider call expected"));
  for (const [method, path, expected] of [
    ["GET", "/health", 200],
    ["GET", "/auth/status", 404],
    ["POST", "/auth/store", 404],
    ["POST", "/turn", 404],
    ["GET", "/unknown", 404],
  ]) {
    const url = "https://example.test" + path;
    const anonymous = await mf.dispatchFetch(url, { method });
    assert.equal(anonymous.status, 401, path);
    await anonymous.body?.cancel();
    const authorized = await mf.dispatchFetch(url, {
      method, headers: { authorization: "Bearer sample" },
    });
    assert.equal(authorized.status, expected, path);
    if (path === "/health") {
      assert.deepEqual(await authorized.json(), { ok: true, service: config.name });
    } else {
      await authorized.body?.cancel();
    }
  }
});

test("native xAI login, scoped status, restart and logout use only synthetic transport", async t => {
  const phases = [];
  const transport = req => {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/device/code")) { phases.push("device"); return Response.json(fixture); }
    if (path.endsWith("/token")) { phases.push("approved"); return Response.json({ access_token: "sample-identity", refresh_token:"private-device", expires_in:3600 }); }
    phases.push("unexpected");
    return Response.json({}, {status: 403});
  };
  const { call, mf, data } = worker(t, transport);
  const list = await call({action: "list"});
  assert.ok(list.ok);
  const subscriptions = builtinProviders().filter(p => p.auth.oauth?.isSubscription)
    .map(p => p.id);
  assert.deepEqual(list.providers.map(p => p.id).sort(), builtinProviders().map(p => p.id).sort());
  for (const p of builtinProviders()) {
    const visible = list.providers.find(item => item.id === p.id);
    assert.equal(visible.key, !!p.auth.apiKey?.login);
    assert.equal(visible.account, p.auth.oauth?.name);
  }
  assert.deepEqual(list.providers.filter(p => p.subscription).map(p => p.id).sort(), subscriptions.sort());
  const start = { action: "start", providerId: "xai", revision: list.revision };
  const page = await call(start);
  assert.equal(page.pending?.code, fixture.user_code);
  assert.equal((await call({action:"list", actor:"second"})).pending?.code, undefined);
  assert.equal((await call({...start, action:"cancel", revision: page.revision, actor:"second"})).ok, false);
  assert.equal((await call(start)).ok, false);
  const done = await finish(call);
  assert.equal(done.active?.providerId, "xai");
  assert.ok(done.active.models.length);
  assert.equal((await call({action:"list",binding:"other-worker-binding"})).active, undefined);
  await mf.dispose();
  const restarted = worker(t, transport, "sample", data);
  const next = await restarted.call({action:"list"});
  assert.deepEqual(next.active, done.active);
  const signedOut = await restarted.call({ action:"logout", revision: next.revision });
  assert.ok(signedOut.ok);
  assert.equal(signedOut.active, undefined);
  assert.deepEqual(phases, ["device","approved"]);
});

test("Codex handles UTF-8 Base64url claims in both device login and the model request", async t => {
  // These labels put both URL-only characters into the encoded JSON.
  const payload = Buffer.from(JSON.stringify({
    label:"😿😾🤿", "https://api.openai.com/auth":{chatgpt_account_id:"sample-identity"},
  })).toString("base64url");
  assert.ok(payload.includes("-") && payload.includes("_"));
  const requests = [];
  const {call} = worker(t, async req => {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/deviceauth/usercode")) return Response.json({...fixture, device_auth_id:"private-device"});
    if (path.endsWith("/deviceauth/token")) return Response.json({authorization_code:"sample",code_verifier:"sample"});
    if (path.endsWith("/oauth/token")) return Response.json({
      access_token:"fixture." + payload + ".fixture",refresh_token:"private-device",expires_in:3600,
    });
    assert.ok(path.endsWith("/codex/responses"));
    assert.ok(req.headers.get("chatgpt-account-id") === "sample-identity");
    requests.push(path);
    const item = {type:"message",role:"assistant",id:"msg_example",content:[]};
    const events = [
      {type:"response.created",response:{id:"example",model:"fixture"}},
      {type:"response.output_item.added",item},
      {type:"response.content_part.added",part:{type:"output_text",text:""}},
      {type:"response.output_text.delta",delta:"Example reply"},
      {type:"response.output_item.done",item:{...item,content:[{type:"output_text",text:"Example reply"}]}},
      {type:"response.completed",response:{id:"example",model:"fixture",status:"completed"}},
    ];
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""),
      {headers:{"content-type":"text/event-stream"}});
  });
  const providerId = "openai-codex";
  await call({action:"start",providerId,revision:"initial"});
  const {active} = await finish(call);
  assert.equal(active?.providerId,providerId);
  const model = active.models[0];
  const answer = await call({action:"turn",id:active.id,providerId,model,prompt:"Example",system:"Test"});
  assert.equal(requests.length,1);
  assert.equal(answer.status,"completed");
  assert.equal(answer.reply,"Example reply");
});

const deviceMethods = [
  ["github-copilot", "/login/device/code"],
  ["meta", "/oidc/device/authorization/"],
  ["kimi-coding", "/api/oauth/device_authorization"],
  ["openai-codex", "/api/accounts/deviceauth/usercode"],
  ["xai", "/oauth2/device/code"],
  ["radius", "/v1/oauth/device"],
];
for (const [providerId, path] of deviceMethods) test(`Pi starts native ${providerId} device mode and honors cancellation`, async t => {
  const seen = [];
  const { call } = worker(t, req => {
    seen.push(new URL(req.url).pathname);
    if (req.url.endsWith("/v1/oauth/token")) return Response.json({error:"authorization_pending"},{status:400});
    if (req.url.endsWith("/deviceauth/token")) return Response.json({}, {status: 403});
    return Response.json({ ...fixture, device_auth_id: "private-device",
      verification_uri_complete: "https://example.test/approve" });
  });
  const start = { action: "start", revision: "initial", providerId, allowModelChanges: providerId === "github-copilot", allowApiAccess: providerId === "meta" };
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

test("Pi copy code stays with its owner, expires on cancel and accepts one answer", async t=>{
  let sends=0;
  const {call}=worker(t,()=>{ sends++;return Response.json({message:"private-device"},{status:403}); });
  const start={action:"start",providerId:"anthropic",revision:"initial"};
  const first=await call(start);
  assert.ok(first.pending?.promptId);
  const answer={action:"answer",revision:first.revision,promptId:first.pending.promptId,code:"fixture-code"};
  assert.equal((await call({action:"list",actor:"other"})).pending,undefined);
  for (const change of [{actor:"other"},{scope:"store",manageStore:true},{promptId:"stale"},{code:" "},{code:"x".repeat(8193)}]) {
    assert.equal((await call({...answer,...change})).ok,false);
  }
  assert.equal((await call({action:"list"})).pending.promptId, answer.promptId);
  const cancelled=await call({action:"cancel",revision:first.revision});
  assert.equal((await call(answer)).ok,false);
  const next=await call({...start,revision:cancelled.revision});
  assert.notEqual(next.pending.promptId,answer.promptId);
  assert.equal((await call({...answer,revision:next.revision})).ok,false);
  assert.equal(sends,0);
  const valid={...answer,revision:next.revision,promptId:next.pending.promptId};
  const results=await Promise.all([call(valid),call(valid)]);
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal((await finish(call)).failed,"sign_in");
  assert.equal(sends,1);
});

test("local listener choices explain the runtime requirement without starting a browser flow", async t=>{
  const {call}=worker(t,()=>assert.fail("Unexpected provider request"));
  for (const id of ["openai","openrouter"]) {
    const page=await call({action:"start",providerId:id,actor:id,revision:"initial"});
    assert.equal(page.failed,"local_callback",id);
    assert.equal(page.pending,undefined);
    assert.equal(page.active,undefined);
  }
});

test("denial leaves no active grant and exposes no provider error payload", async t => {
  const {call} = worker(t, req => req.url.endsWith("/device/code") ? Response.json(fixture) :
    Response.json({ error:"access_denied", error_description:"sample-identity" }, {status:400}));
  assert.ok((await call({action:"start",providerId:"xai",revision:"initial"})).pending);
  const status = await finish(call);
  assert.equal(status.failed, "sign_in");
  assert.equal(status.active, undefined);
});

test("only enabled Pi methods may start and a key never crosses grants", async t => {
  let sends = 0;
  const {call} = worker(t, () => { sends++; return Response.json({},{status:403}); });
  for (const providerId of ["meta","google","unknown"]) {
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

for (const interrupt of [false, true, "timeout"]) test(interrupt === "timeout" ?
  "the shared deadline preserves text received before a model stalls" : interrupt ?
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
    if (interrupt === "timeout") {
      const frame = events.slice(0,3).map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frame));
          setTimeout(() => { try { controller.close(); } catch {} }, 4000).unref();
        },
      });
      return new Response(stream, {headers:{"content-type":"text/event-stream"}});
    }
    if (interrupt) events.splice(3, 3, {type:"error",error:{type:"api_error",message:"sample-identity"}});
    return new Response(events.map(value => "event: " + value.type + "\ndata: " + JSON.stringify(value) + "\n\n").join(""),
      {headers: {"content-type":"text/event-stream"}});
  });
  const start = await call({action:"start",providerId:"anthropic",revision:"initial",secret:"sample-api-key"});
  const model = start.active.models[0];
  const before = Date.now();
  const response = await call({action:"turn", id:start.active.id, providerId:"anthropic", model, prompt:"Example", system:"Test",
    ...(interrupt === "timeout" ? {deadlineAt:before + 750} : {}),
  });
  if (interrupt === "timeout") assert.ok(Date.now() - before < 3500);
  assert.deepEqual(sends,[model]);
  assert.equal(response.status,interrupt ? "interrupted" : "completed");
  assert.equal(response.reply,"Draft saved");
});

test("compiled EmDash buttons drive Pi sign-in and sign-out through the real Worker bundle", async t => {
  const {createHost} = await import("../../tests/host.mjs");
  const {default:plugin} = await import("../../dist/plugin.mjs");
  const {validateBlockResponse} = await import("@emdash-cms/blocks/server");
  const { mf } = worker(t, req => {
    if (req.url.endsWith("/device/code")) return Response.json(fixture);
    if (req.url.endsWith("/token")) return Response.json({access_token:"sample-identity",refresh_token:"private-device",expires_in:3600});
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
  assert.deepEqual(list.flatMap(b => b.elements ?? []).map(b=>b.action_id).filter(s=>s.startsWith("pi_start_")).sort(),
    builtinProviders().filter(p=>p.auth.oauth?.login).map(p=>"pi_start_"+p.id).sort());
  assert.match(JSON.stringify(list), /Claude Pro/);
  assert.match(JSON.stringify(list), /Muse/);
  assert.match(JSON.stringify(list), /Codex device/);
  const meta = await click(list, "pi_start_meta");
  assert.match(JSON.stringify(meta), /pay-as-you-go/);
  const pending = await click(list, "pi_start_xai");
  assert.equal(pending[0].command_line, "sample");
  const reloaded = await ui({type:"page_load"});
  let selection = await click(reloaded,"pi_list");
  for(let i=0; i<60 && !selection.some(b=>b.block_id==="pi-model"); i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    selection = await click(selection,"pi_list");
  }
  const form = selection.find(b => b.block_id==="pi-model");
  const model=form.fields[0].options[1].value;
  const chosen = await ui({type:"form_submit", action_id:form.submit.action_id, values:{model}});
  assert.equal(JSON.parse(await ctx.settings.get("connection")).choices[0].model,"xai/"+model);
  const loggedOut = await click(chosen,"pi_logout");
  assert.equal(JSON.parse(await ctx.settings.get("connection")).choices.length, 0);
  const picker = loggedOut.find(b => b.block_id==="pi-api-provider");
  const details = await ui({type:"form_submit", action_id:picker.submit.action_id,values:{providerId:"anthropic"}});
  const key = details.find(b => b.block_id==="pi-api-key");
  const saved = await ui({type:"form_submit", action_id:key.submit.action_id,
    values:{providerId:"anthropic",secret:"sample-api-key"}});
  assert.ok(saved.some(b=>b.block_id==="pi-model"));
  const personal = await click(saved, "pi_logout");
  const signIn = await click(personal, "pi_start_anthropic");
  const manualForm = signIn.find(b => b.block_id?.startsWith("pi-manual-"));
  assert.equal(manualForm?.fields[0].type, "secret_input");
  assert.ok(signIn.some(b=>b.actions?.[0]?.target?.url?.startsWith("https://")));
  assert.match(JSON.stringify(signIn), /billed separately/);
  const answer = values => ui({type:"form_submit",action_id:manualForm.submit.action_id,values});
  for (const values of [{},{code:" "},{code:"x".repeat(8193)}]) {
    const again = await answer(values);
    assert.ok(again.some(b=>b.block_id===manualForm.block_id));
    assert.match(JSON.stringify(again),/Enter the one-time code/);
  }
  const connected = await answer({code:"fixture-code"});
  const choices = connected.find(b=>b.block_id==="pi-model")?.fields[0].options.slice(1);
  const provider = builtinProviders().find(p=>p.id==="anthropic");
  assert.deepEqual(choices?.map(o=>o.value).sort(), provider.getModels().map(m=>m.id).sort());
  assert.doesNotMatch(JSON.stringify(connected) + await ctx.settings.get("connection"), /fixture-code|code_challenge/);
  await click(connected, "pi_logout");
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

test("an administrator can share API billing but cannot share a subscription", async t => {
  const {call}=worker(t,()=>assert.fail("Unexpected provider request"));
  const shared=await call({action:"list",scope:"store"});
  assert.ok(shared.providers.some(p=>p.id==="meta" && p.key));
  assert.ok(!shared.providers.some(p=>p.subscription));
  for (const scope of ["store","unsupported",null,undefined]) {
    const start=await call({action:"start",scope,manageStore:true,providerId:"xai",revision:"initial"});
    assert.equal(start.ok,false);
  }
});

for (const [providerId, prefix] of [["openai","sk-"],["xai","xai-"]]) test(
  "a shared " + providerId + " connection requires a store API key and remains removable", async t=>{
  const {call}=worker(t,()=>assert.fail("Unexpected request"));
  const store={scope:"store",manageStore:true};
  const start={...store,action:"start",providerId,revision:"initial"};
  for (const secret of ["synthetic-personal-login",prefix," "+prefix+"fixture",prefix+"fixture\nvalue"]) {
    assert.equal((await call({...start,secret})).ok,false);
    assert.equal((await call({action:"list",...store})).active,undefined);
  }
  const saved=await call({...start,secret:prefix+"synthetic-fixture"});
  assert.equal(saved.active?.authType,"api_key");
  assert.equal((await call({action:"list",actor:"second",scope:"store"})).active?.id,saved.active.id);
  assert.equal((await call({...store,action:"logout",revision:saved.revision})).active,undefined);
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
  const shared=await call({action:"start",providerId:"anthropic",revision:"initial",scope:"store",manageStore:true,secret:"sample-api-key"});
  assert.ok(shared.active);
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
    if (path==="/login/oauth/access_token") return Response.json({access_token:"sample-identity",refresh_token:"private-device",expires_in:3600});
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

test("personal and store keys have independent grants, ownership and revocation", async t => {
  let sent = 0;
  const {call}=worker(t, () => { sent++; return Response.json({}, {status:403}); });
  const setup={action:"start",revision:"initial",providerId:"meta",secret:"sample-api-key"};
  const personal=await call({...setup,scope:"personal"});
  assert.ok(personal.active?.models.includes("muse-wonder-1.0"));
  for(const actor of ["second","third"]) {
    assert.equal((await call({action:"list",actor})).active,undefined);
    assert.equal((await call({action:"logout",actor,revision:personal.revision})).ok,false);
  }
  assert.equal((await call({...setup,scope:"store"})).ok,false);
  assert.equal((await call({...setup,scope:"store",providerId:"xai",secret:undefined,manageStore:true})).ok,false);
  const store=await call({...setup,scope:"store",manageStore:true});
  assert.equal(store.active.authType,"api_key");
  assert.notEqual(store.active.id,personal.active.id);
  assert.equal((await call({action:"list",scope:"store",actor:"second"})).active.id,store.active.id);
  const turn={action:"turn",actor:"second",providerId:"meta",model:personal.active.models[0],prompt:"Draft",system:"Test"};
  for (const id of [personal.active.id,store.active.id]) {
    assert.equal((await call({...turn,id})).reason,"auth");
  }
  const remove={action:"logout",scope:"store",revision:store.revision};
  assert.equal((await call(remove)).ok,false);
  assert.ok((await call({...remove,manageStore:true})).ok);
  assert.equal((await call({...turn,scope:"store",id:store.active.id})).reason,"auth");
  assert.equal((await call({action:"list"})).active.id,personal.active.id);
  assert.equal(sent,0);
});

test("a Radius stream ending without a terminal event preserves only received text", async t => {
  let sends = 0;
  const {call} = worker(t, req => {
    if (new URL(req.url).pathname === "/v1/config") return Response.json({baseUrl:"https://example.test",models:[
      {id:"allowed-chat",name:"Approved",input:["text"],cost:{},contextWindow:8192,maxTokens:2048,reasoning:false},
    ]});
    sends++;
    const events = [
      {type:"start"},
      {type:"thinking_start",contentIndex:0},
      {type:"thinking_delta",contentIndex:0,delta:"sample-identity"},
      {type:"thinking_end",contentIndex:0,content:"sample-identity"},
      {type:"text_start",contentIndex:1},
      {type:"text_delta",contentIndex:1,delta:"First "},
      {type:"text_delta",contentIndex:1,delta:"draft"},
    ];
    return new Response(events.map(e => "data: "+JSON.stringify(e)+"\n\n").join(""),
      {headers:{"content-type":"text/event-stream"}});
  });
  const providerId = "radius";
  const page = await call({action:"start", providerId, revision:"initial", secret:"sample-api-key"});
  const reply = await call({action:"turn",id:page.active.id,providerId,model:"allowed-chat",prompt:"Example",system:"Test"});
  assert.equal(sends,1);
  assert.equal(reply.status,"interrupted");
  assert.equal(reply.reply,"First draft");
});

test("an expired turn skips dispatch even if a catalog refresh consumes the remaining time", async t => {
  const requests = [];
  const {call} = worker(t, async req => {
    const path = new URL(req.url).pathname;
    requests.push(path);
    if (path !== "/v1/config") return Response.json({}, {status:403});
    if (requests.length > 1) await new Promise(resolve => setTimeout(resolve, 600));
    return Response.json({baseUrl:"https://example.test", models:[
      {id:"allowed-chat", name:"Approved", input:["text"], cost:{}, contextWindow:8192, maxTokens:2048, reasoning:false},
    ]});
  });
  const providerId = "radius";
  const page = await call({action:"start", providerId, revision:"initial", secret:"sample-api-key"});
  const turn = {action:"turn", id:page.active.id, providerId, model:"allowed-chat", prompt:"Example", system:"Test"};
  assert.equal((await call({...turn, deadlineAt:Date.now()-1})).reason,"timeout");
  assert.deepEqual(requests,["/v1/config"]);
  assert.equal((await call({...turn, deadlineAt:Date.now()+300})).reason,"timeout");
  assert.deepEqual(requests,["/v1/config","/v1/config"]);
});

test("Pi refreshes only the selected dynamic catalog and rechecks it before dispatch", async t => {
  const requests = [];
  let allowed = true;
  const {call} = worker(t, req => {
    const path = new URL(req.url).pathname;
    requests.push(path);
    if (path !== "/v1/config" || !allowed) return Response.json({}, {status:403});
    return Response.json({baseUrl:"https://example.test", models:[
      {id:"allowed-chat", name:"Approved", input:["text"], cost:{}, contextWindow:8192, maxTokens:2048, reasoning:false},
    ]});
  });
  const page = await call({action:"start", providerId:"radius", revision:"initial", secret:"sample-api-key"});
  assert.deepEqual(page.active?.models,["allowed-chat"]);
  allowed = false;
  const turn = await call({action:"turn", id:page.active.id, providerId:"radius", model:"allowed-chat", prompt:"Example", system:"Test"});
  assert.equal(turn.reason,"access");
  const stale = await call({action:"list"});
  assert.deepEqual(stale.active.models, []);
  assert.equal(stale.active.catalogFailed,true);
  assert.deepEqual(requests,["/v1/config","/v1/config","/v1/config"]);
  assert.ok((await call({action:"logout",revision:stale.revision})).ok);
});

test("Pi's built-in key methods accept their native inputs and expose the complete static chat catalog", async t => {
  const {call}=worker(t,()=>assert.fail("Unexpected request"));
  const inventory=await call({action:"list"});
  for (const p of builtinProviders().filter(p=>p.auth.apiKey?.login && !p.refreshModels)) {
    if (inventory.providers.find(entry=>entry.id===p.id).keyLimit) continue;
    const page=await call({action:"start",actor:p.id,providerId:p.id,revision:"initial",secret:"sample-api-key",
      accountId:"a".repeat(32),gatewayId:"example"});
    assert.equal(page.active?.providerId,p.id,p.id);
    assert.deepEqual(page.active.models.slice().sort(),p.getModels().map(m=>m.id).sort(),p.id);
  }
});

test("two EmDash users keep separate choices and must opt into shared API billing", async t => {
  const {createHost} = await import("../../tests/host.mjs");
  const {default:plugin} = await import("../../dist/plugin.mjs");
  const {validateBlockResponse} = await import("@emdash-cms/blocks/server");
  const {mf}=worker(t,()=>assert.fail("Unexpected provider request"));
  const {ctx,route}=createHost({httpFetch:(url,init)=>mf.dispatchFetch(url,init)});
  const page=async(id,input,deny=false)=>{
    const req=route(input);
    req.user={...req.user,id,role:id==="owner"?50:40};
    const response=await plugin.routes.admin.handler(req,ctx);
    const check=validateBlockResponse(response);
    assert.ok(check.valid,JSON.stringify(check.errors));
    assert.equal(response.toast?.type==="error",deny,response.toast?.message);
    assert.doesNotMatch(JSON.stringify(response)+await ctx.settings.get("connection"),/sample-api-key/);
    if (input.type === "page_load") return response.blocks;
    return response.blocks.find(b=>b.type==="tab").panels;
  };
  const click=(id,action_id,value,deny)=>page(id,{type:"block_action",action_id,value},deny);
  const form=(panels,block)=>panels[1].blocks.find(b=>b.block_id===block)?.submit.action_id;
  const submit=(id,action_id,values,deny)=>page(id,{type:"form_submit",action_id,values},deny);
  const load=async id=>JSON.stringify(await page(id,{type:"page_load"}));
  const owner="owner", editor="editor.two";
  await submit(owner,"save_connection",{workerUrl:"https://example.test",workerToken:"sample"});
  const personal=await click(owner,"pi_list");
  for (const providerId of ["typesafe","amazon-bedrock","azure"]) {
    const limited=await submit(owner,form(personal,"pi-api-provider"),{providerId});
    assert.equal(form(limited,"pi-api-key"),undefined);
  }
  for (const [providerId,accountId,pattern] of [
    ["cloudflare-workers-ai","123",/32 hexadecimal characters/],
    ["cloudflare-ai-gateway","b".repeat(32),/Gateway ID must/],
  ]) {
    const screen=await submit(owner,form(personal,"pi-api-provider"),{providerId});
    const retry=await submit(owner,form(screen,"pi-api-key"),{accountId,gatewayId:"private/gateway",secret:"sample-api-key"},true);
    assert.match(JSON.stringify(retry[1]),pattern);
    assert.doesNotMatch(JSON.stringify(retry),/private\/gateway|bbbbbbbbbbbbbbbb/);
    assert.equal(form(retry,"pi-api-key"),form(screen,"pi-api-key"));
  }
  const details=await submit(owner,form(personal,"pi-api-provider"),{providerId:"anthropic"});
  const key=form(details,"pi-api-key");
  const value={secret:"sample-api-key"};
  await submit(editor,key,value,true);
  const options=await submit(owner,key,value);
  const model=options[1].blocks.find(b=>b.block_id==="pi-model").fields[0].options[1].value;
  await submit(owner,form(options,"pi-model"),{model});
  assert.ok((await load(owner)).includes("anthropic/"+model));
  assert.ok(!(await load(editor)).includes("anthropic/"+model));
  assert.equal(form(await click(editor,"pi_store_list"),"pi-api-provider"),undefined);
  const shared=await click(owner,"pi_store_list");
  const openai=form(await submit(owner,form(shared,"pi-api-provider"),{providerId:"openai"}),"pi-api-key");
  const refused=await submit(owner,openai,{secret:"synthetic-personal-login"},true);
  assert.match(JSON.stringify(refused[1]),/store-owned OpenAI API key/);
  assert.doesNotMatch(JSON.stringify(refused),/synthetic-personal-login/);
  const xai=form(await submit(owner,form(shared,"pi-api-provider"),{providerId:"xai"}),"pi-api-key");
  const invalid=await submit(owner,xai,{secret:"synthetic-personal-login"},true);
  assert.match(JSON.stringify(invalid[1]),/store-owned xAI API key/);
  assert.doesNotMatch(JSON.stringify(invalid),/synthetic-personal-login/);
  const storeKey=form(await submit(owner,form(shared,"pi-api-provider"),{providerId:"openrouter"}),"pi-api-key");
  await submit(editor,storeKey,value,true);
  const sample=id=>({proposalId:id, model:"test", collection:"pages",entryId:"about",summary:"change "+id,
    targetTool:"content:collaborate",createdAt:new Date(0).toISOString()});
  await ctx.kv.set("proposal_ledger",{version:1,
    pending:Array.from({length:20},(_,i)=>sample("p"+i)),
    decisions:Array.from({length:20},(_,i)=>({proposal:sample("d"+i),decision:"approved",reviewerId:"u1",decidedAt:new Date(0).toISOString()})),
  });
  const stored=await submit(owner,storeKey,value);
  assert.ok(!(await load(editor)).includes("Store ·"));
  let choice=await click(editor,"pi_store_list");
  const models=[];
  const expected=builtinProviders().find(p=>p.id==="openrouter").getModels().map(m=>m.id);
  const nextButton=blocks=>blocks.flatMap(b=>b.elements??[]).find(b=>b.label==="Next models");
  const firstNext=nextButton(choice[1].blocks);
  while (models.length < expected.length) {
    const blocks=choice[1].blocks;
    const options=blocks.find(b=>b.block_id==="pi-model").fields[0].options.slice(1);
    assert.ok(options.length);
    models.push(...options.map(o=>o.value));
    const next=nextButton(blocks);
    if (!next) break;
    choice=await click(editor,next.action_id,next.value);
  }
  assert.deepEqual(models.slice().sort(),expected.sort());
  await submit(editor,form(choice,"pi-model"),{model:models.at(-1)});
  const current=await click(editor,"pi_store_list");
  assert.equal(current[1].blocks.find(b=>b.block_id==="pi-model").fields[0].initial_value,models.at(-1));
  assert.ok((await load(editor)).includes("Send using store billing"));
  const revoke=stored[1].blocks.flatMap(b=>b.elements??[]).find(b=>b.action_id==="pi_store_logout");
  await click(editor,revoke.action_id,revoke.value,true);
  await click(owner,revoke.action_id,revoke.value);
  assert.ok(!(await load(editor)).includes("Send using store billing"));
  assert.ok((await load(owner)).includes("anthropic/"+model));
  await submit(editor,form(choice,"pi-model"),{model:models[0]},true);
  await click(editor,firstNext.action_id,firstNext.value,true);
});

test("each selectable static key provider reaches the guarded synthetic transport",async t=>{
  let requests=0;
  const deny=()=>{requests++;return Response.json({},{status:403});};
  const {call}=worker(t,deny,"sample",undefined,{AZURE_OPENAI_RESOURCE_NAME:"fixture"});
  const inventory=await call({action:"list"});
  assert.deepEqual(inventory.providers.filter(p=>p.keyLimit).map(p=>p.id).sort(),["amazon-bedrock","typesafe"]);
  const key={action:"start",secret:"sample-api-key",revision:"initial",accountId:"a".repeat(32),gatewayId:"example"};
  assert.equal((await call({...key,providerId:"amazon-bedrock"})).ok,false);
  for (const p of builtinProviders().filter(p=>p.auth.apiKey?.login && !p.refreshModels && p.getModels().length)) {
    if (p.id==="amazon-bedrock") continue;
    const session=await call({...key,actor:p.id,providerId:p.id});
    assert.ok(session.active,p.id);
    requests=0;
    const turn=await call({action:"turn",actor:p.id,id:session.active.id,providerId:p.id,model:session.active.models[0],prompt:"Example",system:"Test"});
    assert.equal(requests,1,p.id);
    assert.equal(turn.reason,"access",p.id);
  }
});

test("plan keys remain available personally and cannot be shared even by an administrator",async t=>{
  const {call}=worker(t,()=>assert.fail("No model request expected"));
  const personal=await call({action:"list"});
  const shared=await call({action:"list",scope:"store"});
  for (const id of ["qwen-token-plan-individual","qwen-token-plan-individual-cn","qwen-token-plan","qwen-token-plan-cn",
    "github-copilot","kimi-coding","opencode-go","zai","zai-coding-cn",
    "xiaomi-token-plan-ams","xiaomi-token-plan-sgp","xiaomi-token-plan-cn"]) {
    assert.ok(personal.providers.find(p=>p.id===id)?.key,id);
    const key={action:"start",providerId:id,actor:id,revision:"initial",secret:"sample-api-key"};
    assert.equal((await call({...key,scope:"store",manageStore:true})).ok,false,id);
    assert.equal(shared.providers.find(p=>p.id===id)?.key,false,id);
    assert.equal((await call(key)).active?.providerId,id);
  }
  assert.equal((await call({action:"list",scope:"store"})).active,undefined);
});
