import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Kysely } from "kysely";
import { Role } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { POST as mcpPost } from "emdash/internal/routes/api/mcp";
import {
  createEmDashMcpCaller,
  createSelectedTitleAuthority,
  createSelectionStore,
  requestSelectedTitleRead,
} from "../../host/selected-title.mjs";

// Build Worker from an isolated directory so accidental imports outside worker/ fail.
const project = mkdtempSync(join(tmpdir(), "pi-selected-title-"));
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

const BINDING = "sample-issue01-binding";
const SITE_ID = "site-magazine-issue-01";
const WORKER_TOKEN = "sample-worker-token";
const API_KEY = "sample-api-key";
const PROJECT_LINK = "https://site.example.test/_emdash/admin/workspace/projects/issue-01";

function anthropicSse(events) {
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function anthropicToolUse(model, id = "toolu_title_1") {
  return anthropicSse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "content_get", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}

function anthropicText(model, text) {
  return anthropicSse([
    { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", content: [], model, usage: { input_tokens: 14, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]);
}

function bootWorker({ data, authority, outboundService }) {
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
      },
      serviceBindings: {
        EMDASH_SITE: (request) => authority.handleRequest(request),
      },
      outboundService,
    }),
    resourcePersistencePath: data,
  });

  async function piCall(actor, input) {
    const res = await mf.dispatchFetch("https://worker.invalid/pi", {
      method: "POST",
      headers: { authorization: `Bearer ${WORKER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ binding: BINDING, actor, scope: "personal", ...input }),
    });
    return { status: res.status, body: await res.json() };
  }

  async function readTaskCall(input) {
    const res = await mf.dispatchFetch("https://worker.invalid/durable/read-task", {
      method: "POST",
      headers: { authorization: `Bearer ${WORKER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const text = await res.text();
    assert.doesNotMatch(text, /SECRET_|essay_plate|sample-api-key|sel_/);
    return { status: res.status, body: JSON.parse(text) };
  }

  return { mf, piCall, readTaskCall };
}

async function setupGrant(piCall, actor) {
  const res = await piCall(actor, { action: "start", providerId: "anthropic", revision: "initial", secret: API_KEY });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  return {
    scope: "personal",
    id: res.body.active.id,
    providerId: "anthropic",
    modelId: res.body.active.models[0],
  };
}

test("durable read task integrates with host/selected-title.mjs over real EmDash 1.8.0 Issue 01 entries", async (t) => {
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  t.after(() => db.destroy());
  await runMigrations(db);
  const schema = new SchemaRegistry(db);

  await schema.createCollection({ slug: "pages", label: "Pages", labelSingular: "Page" });
  await schema.createField("pages", { slug: "title", label: "Title", type: "string" });
  await schema.createField("pages", { slug: "internal_notes", label: "Notes", type: "string" });
  await schema.createCollection({ slug: "posts", label: "Posts", labelSingular: "Post" });
  await schema.createField("posts", { slug: "title", label: "Title", type: "string" });
  await schema.createCollection({ slug: "photo_essays", label: "Photo Essays", labelSingular: "Photo Essay" });
  await schema.createField("photo_essays", { slug: "title", label: "Title", type: "string" });
  await schema.createField("photo_essays", { slug: "essay_plate", label: "Essay Plate", type: "string" });

  const now = new Date().toISOString();
  await db.insertInto("taxonomies").values({
    id: "term_interviews",
    name: "categories",
    slug: "interviews",
    label: "Interviews",
    locale: "en",
  }).execute();

  const coverRes = await handleContentCreate(db, "pages", {
    slug: "issue-01-cover",
    data: { title: "Issue 01: Autumn Light", internal_notes: "SECRET_COVER_NOTE" },
    status: "published",
  });
  const interviewRes = await handleContentCreate(db, "posts", {
    slug: "maya-lin-studio",
    data: { title: "Studio Notes: Maya Lin" },
    status: "published",
  });
  await db.insertInto("content_taxonomies").values({
    collection: "posts",
    entry_id: interviewRes.data.item.id,
    taxonomy_id: "term_interviews",
    status: "published",
    locale: "en",
    created_at: now,
  }).execute();
  const essayRes = await handleContentCreate(db, "photo_essays", {
    slug: "quiet-rooms",
    data: { title: "Quiet Rooms", essay_plate: "SECRET_PLATE_01.jpg" },
    status: "published",
  });
  const blankRes = await handleContentCreate(db, "photo_essays", {
    slug: "blank-study",
    data: { title: "", essay_plate: "SECRET_PLATE_02.jpg" },
    status: "published",
  });
  const sameSlugPostRes = await handleContentCreate(db, "posts", {
    slug: "issue-01-cover",
    data: { title: "Interview: Behind the Cover" },
    status: "published",
  });

  const targetOf = (collection, res) => ({
    collection,
    id: res.data.item.id,
    locale: res.data.item.locale,
    rev: res.data._rev,
    field: "title",
  });
  const coverTarget = targetOf("pages", coverRes);
  const interviewTarget = targetOf("posts", interviewRes);
  const essayTarget = targetOf("photo_essays", essayRes);
  const blankTarget = targetOf("photo_essays", blankRes);
  const sameSlugPostTarget = targetOf("posts", sameSlugPostRes);

  const actors = new Map([
    ["editor-a", { id: "editor-a", role: Role.EDITOR, scopes: ["content:read"], active: true }],
    ["editor-b", { id: "editor-b", role: Role.EDITOR, scopes: ["content:read"], active: true }],
  ]);
  let reads = 0;
  let forceMissingField = false;
  const emdash = {
    config: {},
    getEnabledPluginMcpTools: async () => [],
    handleContentGet: (...args) => {
      reads += 1;
      return handleContentGet(db, ...args);
    },
  };
  const baseCaller = createEmDashMcpCaller({ mcpPost, emdash });
  const selections = createSelectionStore();
  const authority = createSelectedTitleAuthority({
    siteId: SITE_ID,
    resolveActor: (id) => actors.get(id) ?? null,
    selections,
    callContentGet: async (params) => {
      const res = await baseCaller(params);
      if (forceMissingField && res.ok) {
        return { ok: true, data: { ...res.data, item: { ...res.data.item, data: { essay_plate: "SECRET_PLATE_03.jpg" } } } };
      }
      return res;
    },
  });

  const modelPayloads = [];
  const deterministicModel = async (request) => {
    const body = await request.json();
    modelPayloads.push(body);
    const hasToolResult = body.messages.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result"));
    if (!hasToolResult) return anthropicToolUse(body.model);
    const toolResult = body.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((c) => c.type === "tool_result");
    const observed = Array.isArray(toolResult.content)
      ? toolResult.content.map((c) => c.text).join("")
      : toolResult.content;
    return anthropicText(body.model, `Reviewed title: ${JSON.stringify(observed)}`);
  };

  const data = mkdtempSync(join(tmpdir(), "pi-issue01-do-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  let instance = bootWorker({ data, authority, outboundService: deterministicModel });
  let disposed = false;
  t.after(async () => {
    if (!disposed) await instance.mf.dispose();
  });

  const grantA = await setupGrant(instance.piCall, "editor-a");
  const grantB = await setupGrant(instance.piCall, "editor-b");

  // 1. Project link is never authority (zero reads, zero model calls).
  const projectDenied = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: PROJECT_LINK,
    requestId: "req-project-link",
    prompt: "Review title.",
    target: coverTarget,
    grant: grantA,
  });
  assert.equal(projectDenied.status, 403);
  assert.equal(reads, 0);
  assert.equal(modelPayloads.length, 0);

  // 2. Single-title reads on cover page, Interviews post, photo_essays (normal + blank), and same-slug post.
  for (const [reqId, target, expected] of [
    ["req-cover", coverTarget, "Issue 01: Autumn Light"],
    ["req-interview", interviewTarget, "Studio Notes: Maya Lin"],
    ["req-same-slug-post", sameSlugPostTarget, "Interview: Behind the Cover"],
    ["req-essay", essayTarget, "Quiet Rooms"],
    ["req-blank", blankTarget, ""],
  ]) {
    const issued = await authority.issueSelection({ actorId: "editor-a", target });
    assert.equal(issued.ok, true, reqId);
    const res = await instance.readTaskCall({
      action: "start",
      binding: BINDING,
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: issued.selectionToken,
      requestId: reqId,
      prompt: "Review the selected title.",
      target,
      grant: grantA,
    });
    assert.equal(res.status, 200, `${reqId}: ${JSON.stringify(res)}`);
    assert.equal(res.body.status, "done");
    assert.equal(res.body.readsCompleted, 1);
    assert.equal(res.body.finding, `Reviewed title: ${JSON.stringify(expected)}`);
  }

  // 3. Missing field propagates cleanly as 422 MISSING_FIELD (distinct from 403/409).
  const missingSel = await authority.issueSelection({ actorId: "editor-a", target: essayTarget });
  assert.equal(missingSel.ok, true);
  forceMissingField = true;
  const missingRes = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: missingSel.selectionToken,
    requestId: "req-missing-field",
    prompt: "Review the selected title.",
    target: essayTarget,
    grant: grantA,
  });
  forceMissingField = false;
  assert.equal(missingRes.status, 422);
  assert.equal(missingRes.body.error, "MISSING_FIELD");

  // 4. Parked task -> Worker restart -> Editor B denied, revoked Editor A denied -> re-authorized Editor A completes.
  const parkedSel = await authority.issueSelection({ actorId: "editor-a", target: coverTarget });
  assert.equal(parkedSel.ok, true);
  const readsBeforePark = reads;
  const parked = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: parkedSel.selectionToken,
    requestId: "req-parked-cover",
    prompt: "Review the cover title.",
    target: coverTarget,
    grant: grantA,
    checkpoint: "after_read",
  });
  assert.equal(parked.status, 200);
  assert.equal(parked.body.status, "awaiting_resume");
  assert.equal(parked.body.readsCompleted, 1);

  await instance.mf.dispose();
  disposed = true;
  instance = bootWorker({ data, authority, outboundService: deterministicModel });
  disposed = false;

  // Editor B with their own fresh selection on the same entry cannot inspect or resume Editor A's task.
  const selB = await authority.issueSelection({ actorId: "editor-b", target: coverTarget });
  assert.equal(selB.ok, true);
  for (const action of ["status", "resume", "result"]) {
    const deniedB = await instance.readTaskCall({
      action,
      binding: BINDING,
      site: SITE_ID,
      actor: "editor-b",
      selectionToken: selB.selectionToken,
      taskId: parked.body.taskId,
      ...(action === "resume" ? { grant: grantB } : {}),
    });
    assert.equal(deniedB.status, 403, `editor-b ${action}`);
    assert.equal(deniedB.body.finding, undefined);
  }

  // Editor A temporarily loses content:read -> denied on resume and result with zero replay.
  actors.set("editor-a", { id: "editor-a", role: Role.EDITOR, scopes: [], active: true });
  for (const action of ["resume", "result"]) {
    const deniedA = await instance.readTaskCall({
      action,
      binding: BINDING,
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: parkedSel.selectionToken,
      taskId: parked.body.taskId,
      ...(action === "resume" ? { grant: grantA } : {}),
    });
    assert.equal(deniedA.status, 403, `revoked editor-a ${action}`);
    assert.equal(deniedA.body.finding, undefined);
  }
  actors.set("editor-a", { id: "editor-a", role: Role.EDITOR, scopes: ["content:read"], active: true });

  // Restore rights -> same submission completes with zero replay of content_get.
  const resumed = await instance.readTaskCall({
    action: "resume",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: parkedSel.selectionToken,
    taskId: parked.body.taskId,
    grant: grantA,
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.status, "done");
  assert.equal(resumed.body.readsCompleted, 1);
  assert.equal(resumed.body.finding, 'Reviewed title: "Issue 01: Autumn Light"');
  // 1 issueSelection + 1 /read-field + 4 live target revalidations on /authorize (status, resume, after_tool, result).
  assert.equal(reads, readsBeforePark + 6);

  // 4b. Missing field during pause preserves 422 MISSING_FIELD on status, resume, and result.
  const parkedMissingSel = await authority.issueSelection({ actorId: "editor-a", target: essayTarget });
  assert.equal(parkedMissingSel.ok, true);
  const parkedMissing = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: parkedMissingSel.selectionToken,
    requestId: "req-parked-missing-essay",
    prompt: "Review the essay title.",
    target: essayTarget,
    grant: grantA,
    checkpoint: "after_read",
  });
  assert.equal(parkedMissing.status, 200);
  assert.equal(parkedMissing.body.status, "awaiting_resume");

  forceMissingField = true;
  for (const action of ["status", "resume", "result"]) {
    const missingDuringPause = await instance.readTaskCall({
      action,
      binding: BINDING,
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: parkedMissingSel.selectionToken,
      taskId: parkedMissing.body.taskId,
      ...(action === "resume" ? { grant: grantA } : {}),
    });
    assert.equal(missingDuringPause.status, 422, `missing during pause ${action}`);
    assert.equal(missingDuringPause.body.error, "MISSING_FIELD", `missing code during pause ${action}`);
    assert.equal(missingDuringPause.body.finding, undefined, `missing during pause no leak ${action}`);
  }
  forceMissingField = false;

  // 4c. Edit during pause (_rev changed) preserves 409 STALE_TARGET on status, resume, and result.
  const parkedEditSel = await authority.issueSelection({ actorId: "editor-a", target: coverTarget });
  assert.equal(parkedEditSel.ok, true);
  const parkedEdit = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: parkedEditSel.selectionToken,
    requestId: "req-parked-edit-cover",
    prompt: "Review the cover title.",
    target: coverTarget,
    grant: grantA,
    checkpoint: "after_read",
  });
  assert.equal(parkedEdit.status, 200);
  assert.equal(parkedEdit.body.status, "awaiting_resume");

  // 5. Stale selection fails closed with 409, then fresh selection rereads updated title cleanly.
  const updated = await handleContentUpdate(db, "pages", coverTarget.id, {
    data: { title: "Issue 01: Autumn Light (Revised)" },
    _rev: coverTarget.rev,
  });
  assert.equal(updated.success, true);

  for (const action of ["status", "resume", "result"]) {
    const deniedEdited = await instance.readTaskCall({
      action,
      binding: BINDING,
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: parkedEditSel.selectionToken,
      taskId: parkedEdit.body.taskId,
      ...(action === "resume" ? { grant: grantA } : {}),
    });
    assert.equal(deniedEdited.status, 409, `edited during pause ${action}`);
    assert.equal(deniedEdited.body.error, "STALE_TARGET", `edited code during pause ${action}`);
    assert.equal(deniedEdited.body.finding, undefined, `edited during pause no leak ${action}`);
  }
  const staleTask = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: parkedSel.selectionToken,
    requestId: "req-stale-cover",
    prompt: "Review cover title.",
    target: coverTarget,
    grant: grantA,
  });
  assert.equal(staleTask.status, 409);
  assert.equal(staleTask.body.error, "STALE_TARGET");

  const freshTarget = { ...coverTarget, rev: updated.data._rev };
  const freshSel = await authority.issueSelection({ actorId: "editor-a", target: freshTarget });
  assert.equal(freshSel.ok, true);
  const reread = await instance.readTaskCall({
    action: "start",
    binding: BINDING,
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: freshSel.selectionToken,
    requestId: "req-reread-cover",
    prompt: "Review revised cover title.",
    target: freshTarget,
    grant: grantA,
  });
  assert.equal(reread.status, 200);
  assert.equal(reread.body.status, "done");
  assert.equal(reread.body.finding, 'Reviewed title: "Issue 01: Autumn Light (Revised)"');

  // Verify model never received unselected fields or selection tokens.
  for (const body of modelPayloads) {
    assert.doesNotMatch(JSON.stringify(body), /SECRET_|essay_plate|internal_notes|sel_/);
  }

  // 6. Host helper requestSelectedTitleRead() runs issueSelection + Worker /durable/read-task and stays read-only.
  const helperOk = await requestSelectedTitleRead({
    authority,
    workerFetch: (url, init) => instance.mf.dispatchFetch(url, init),
    workerToken: WORKER_TOKEN,
    binding: BINDING,
    siteId: SITE_ID,
    actorId: "editor-a",
    target: freshTarget,
    grant: grantA,
    requestId: "req-helper-ok",
    prompt: "Review revised cover title.",
  });
  assert.equal(helperOk.ok, true);
  assert.equal(helperOk.readOnly, true);
  assert.equal(helperOk.status, "done");
  assert.equal(helperOk.readsCompleted, 1);
  assert.equal(helperOk.finding, 'Reviewed title: "Issue 01: Autumn Light (Revised)"');

  const helperStale = await requestSelectedTitleRead({
    authority,
    workerFetch: (url, init) => instance.mf.dispatchFetch(url, init),
    workerToken: WORKER_TOKEN,
    binding: BINDING,
    siteId: SITE_ID,
    actorId: "editor-a",
    target: coverTarget,
    grant: grantA,
    requestId: "req-helper-stale",
    prompt: "Review stale title.",
  });
  assert.equal(helperStale.ok, false);
  assert.equal(helperStale.status, 409);
  assert.equal(helperStale.error, "STALE_TARGET");

  const helperNoToken = await requestSelectedTitleRead({
    authority,
    workerFetch: (url, init) => instance.mf.dispatchFetch(url, init),
    workerToken: "",
    binding: BINDING,
    siteId: SITE_ID,
    actorId: "editor-a",
    target: freshTarget,
    grant: grantA,
    requestId: "req-helper-disc",
    prompt: "Review title.",
  });
  assert.equal(helperNoToken.ok, false);
  assert.equal(helperNoToken.status, 503);
  assert.equal(helperNoToken.error, "PROVIDER_DISCONNECTED");
});
