import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Kysely } from "kysely";
import { Role } from "@emdash-cms/auth";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { POST as mcpPost } from "emdash/internal/routes/api/mcp";
import {
  createEmDashMcpCaller,
  createSelectedTitleAuthority,
  createSelectionStore,
} from "../host/selected-title.mjs";

const emdashDist = dirname(dirname(fileURLToPath(import.meta.resolve("emdash/db"))));
const { n: SchemaRegistry } = await import(pathToFileURL(join(emdashDist, "registry-Dg5xaqhx.mjs")).href);
const {
  w: handleContentCreate,
  O: handleContentGet,
  B: handleContentUpdate,
} = await import(pathToFileURL(join(emdashDist, "hook-result-BEjUpDbZ.mjs")).href);

const SITE_ID = "site-magazine-issue-01";
const PROJECT_LINKS = Object.freeze({
  issue01: "https://site.example.test/_emdash/admin/workspace/projects/issue-01",
  issue02: "https://site.example.test/_emdash/admin/workspace/projects/issue-02",
});

async function createIssue01Fixture() {
  const db = new Kysely({ dialect: createDialect({ url: ":memory:" }) });
  await runMigrations(db);
  const schema = new SchemaRegistry(db);

  await schema.createCollection({ slug: "pages", label: "Pages", labelSingular: "Page" });
  await schema.createField("pages", { slug: "title", label: "Title", type: "string" });
  await schema.createField("pages", { slug: "internal_notes", label: "Internal Notes", type: "string" });

  await schema.createCollection({ slug: "posts", label: "Posts", labelSingular: "Post" });
  await schema.createField("posts", { slug: "title", label: "Title", type: "string" });
  await schema.createField("posts", { slug: "body", label: "Body", type: "string" });

  await schema.createCollection({ slug: "photo_essays", label: "Photo Essays", labelSingular: "Photo Essay" });
  await schema.createField("photo_essays", { slug: "title", label: "Title", type: "string" });
  await schema.createField("photo_essays", { slug: "essay_plate", label: "Essay Plate", type: "string" });

  await schema.createCollection({ slug: "photo_plates", label: "Photo Plates", labelSingular: "Photo Plate" });
  await schema.createField("photo_plates", { slug: "essay_plate", label: "Essay Plate", type: "string" });

  // Attach real EmDash taxonomy term ("categories" -> "interviews") for the Interview post.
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
    data: { title: "Studio Notes: Maya Lin", body: "SECRET_INTERVIEW_BODY" },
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

  const sameSlugPostRes = await handleContentCreate(db, "posts", {
    slug: "issue-01-cover",
    data: { title: "Interview: Behind the Cover", body: "SECRET_SAME_SLUG_BODY" },
    status: "published",
  });
  const essayRes = await handleContentCreate(db, "photo_essays", {
    slug: "quiet-rooms",
    data: { title: "Quiet Rooms", essay_plate: "SECRET_PLATE_01.jpg" },
    status: "published",
  });
  const blankEssayRes = await handleContentCreate(db, "photo_essays", {
    slug: "blank-study",
    data: { title: "", essay_plate: "SECRET_PLATE_02.jpg" },
    status: "published",
  });
  const missingTitleRes = await handleContentCreate(db, "photo_plates", {
    slug: "untitled-plate",
    data: { essay_plate: "SECRET_PLATE_03.jpg" },
    status: "published",
  });

  for (const res of [coverRes, interviewRes, sameSlugPostRes, essayRes, blankEssayRes, missingTitleRes]) {
    assert.equal(res.success, true, JSON.stringify(res));
  }

  const actors = new Map([
    ["editor-a", { id: "editor-a", name: "Editor A", role: Role.EDITOR, scopes: ["content:read"], active: true }],
    ["editor-b", { id: "editor-b", name: "Editor B", role: Role.EDITOR, scopes: ["content:read"], active: true }],
    ["author-c", { id: "author-c", name: "Author C", role: Role.AUTHOR, scopes: ["content:read"], active: true }],
    ["sub-d", { id: "sub-d", name: "Subscriber D", role: Role.SUBSCRIBER, scopes: ["content:read"], active: true }],
  ]);

  let mcpReads = 0;
  let revokeOnAfterTool = false;
  const emdash = {
    config: {},
    getEnabledPluginMcpTools: async () => [],
    handleContentGet: (...args) => {
      mcpReads += 1;
      return handleContentGet(db, ...args);
    },
  };
  const callContentGet = createEmDashMcpCaller({ mcpPost, emdash });
  const selections = createSelectionStore();
  const authority = createSelectedTitleAuthority({
    siteId: SITE_ID,
    resolveActor: (id) => actors.get(id) ?? null,
    selections,
    callContentGet,
    checkSelection: ({ phase }) => !(revokeOnAfterTool && phase === "after_tool"),
  });

  const targetOf = (collection, res) => ({
    collection,
    id: res.data.item.id,
    locale: res.data.item.locale,
    rev: res.data._rev,
    field: "title",
  });

  const postJson = async (path, body) => {
    const res = await authority.handleRequest(new Request(`https://emdash-site.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    const text = await res.text();
    assert.doesNotMatch(text, /SECRET_|essay_plate|internal_notes|sel_/);
    return { status: res.status, body: JSON.parse(text) };
  };

  return {
    db,
    actors,
    authority,
    postJson,
    targets: {
      cover: targetOf("pages", coverRes),
      interview: targetOf("posts", interviewRes),
      sameSlugPost: targetOf("posts", sameSlugPostRes),
      essay: targetOf("photo_essays", essayRes),
      blankEssay: targetOf("photo_essays", blankEssayRes),
      missingTitle: targetOf("photo_plates", missingTitleRes),
    },
    getReads: () => mcpReads,
    setRevokeOnAfterTool: (value) => { revokeOnAfterTool = value; },
    async updateTitle(collection, target, nextTitle) {
      const res = await handleContentUpdate(db, collection, target.id, {
        data: { title: nextTitle },
        _rev: target.rev,
      });
      assert.equal(res.success, true, JSON.stringify(res));
      return { ...target, rev: res.data._rev };
    },
    async destroy() {
      await db.destroy();
    },
  };
}

test("Issue 01 host adapter enforces collection-qualified identity and distinct restricted, missing, and blank boundaries", async (t) => {
  const fx = await createIssue01Fixture();
  t.after(() => fx.destroy());

  // 1. Cover page, Interviews post, and photo_essays custom entry read only the single title.
  for (const [label, target, expectedTitle] of [
    ["cover", fx.targets.cover, "Issue 01: Autumn Light"],
    ["interview", fx.targets.interview, "Studio Notes: Maya Lin"],
    ["sameSlugPost", fx.targets.sameSlugPost, "Interview: Behind the Cover"],
    ["essay", fx.targets.essay, "Quiet Rooms"],
  ]) {
    const issued = await fx.authority.issueSelection({ actorId: "editor-a", target });
    assert.equal(issued.ok, true, `${label}: ${JSON.stringify(issued)}`);
    assert.equal(issued.blank, false);
    const read = await fx.postJson("/read-field", {
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: issued.selectionToken,
      target,
    });
    assert.equal(read.status, 200, label);
    assert.equal(read.body.value, expectedTitle, label);
    assert.equal(read.body.blank, false, label);
    assert.equal(read.body.collection, target.collection, label);
    assert.equal(read.body.id, target.id, label);
    assert.equal(read.body.field, "title", label);
  }

  // 2. Collection-qualified identity: pairing the post's ID with "pages" fails closed as stale/not found.
  const wrongCol = await fx.authority.issueSelection({
    actorId: "editor-a",
    target: { ...fx.targets.sameSlugPost, collection: "pages" },
  });
  assert.equal(wrongCol.ok, false);
  assert.equal(wrongCol.status, 409);
  assert.equal(wrongCol.code, "STALE_TARGET");

  // 3. Blank value ("") on photo_essays is distinct from missing field and restricted access.
  const blankIssued = await fx.authority.issueSelection({ actorId: "editor-a", target: fx.targets.blankEssay });
  assert.equal(blankIssued.ok, true);
  assert.equal(blankIssued.blank, true);
  const blankRead = await fx.postJson("/read-field", {
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: blankIssued.selectionToken,
    target: fx.targets.blankEssay,
  });
  assert.equal(blankRead.status, 200);
  assert.equal(blankRead.body.value, "");
  assert.equal(blankRead.body.blank, true);

  // 4. Missing field on photo_plates returns 422 MISSING_FIELD (distinct from 403 restricted and 200 blank).
  const missingIssued = await fx.authority.issueSelection({ actorId: "editor-a", target: fx.targets.missingTitle });
  assert.equal(missingIssued.ok, false);
  assert.equal(missingIssued.status, 422);
  assert.equal(missingIssued.code, "MISSING_FIELD");
  assert.equal(missingIssued.reason, "missing_field");

  // 5. Restricted actors fail closed with 403 FORBIDDEN (distinct from 422 missing and 200 blank).
  for (const actorId of ["author-c", "sub-d", "missing-actor"]) {
    const denied = await fx.authority.issueSelection({ actorId, target: fx.targets.cover });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 403);
    assert.equal(denied.code, "FORBIDDEN");
    assert.equal(denied.reason, "restricted");
  }

  // Non-title field and implicit "current" ID are rejected before reading.
  for (const badTarget of [
    { ...fx.targets.essay, field: "essay_plate" },
    { ...fx.targets.cover, id: "current" },
    { ...fx.targets.cover, projectLink: PROJECT_LINKS.issue01 },
  ]) {
    const bad = await fx.authority.issueSelection({ actorId: "editor-a", target: badTarget });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
  }
});

test("project links are never authority; actor switches, revocations, TOCTOU, and stale revisions fail closed", async (t) => {
  const fx = await createIssue01Fixture();
  t.after(() => fx.destroy());

  // 1. Project link cannot authorize /authorize or /read-field.
  const readsBefore = fx.getReads();
  for (const body of [
    { site: SITE_ID, actor: "editor-a", phase: "start", selectionToken: PROJECT_LINKS.issue01, target: fx.targets.cover },
    { site: SITE_ID, actor: "editor-a", phase: "start", selectionToken: PROJECT_LINKS.issue02, target: fx.targets.cover },
  ]) {
    const denied = await fx.postJson("/authorize", body);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.reason, "restricted");
  }
  const extraField = await fx.postJson("/authorize", {
    site: SITE_ID,
    actor: "editor-a",
    phase: "start",
    selectionToken: "sel_fake",
    target: fx.targets.cover,
    projectLink: PROJECT_LINKS.issue01,
  });
  assert.equal(extraField.status, 403);
  assert.equal(fx.getReads(), readsBefore);

  // 2. Editor A's selection token cannot be used by Editor B.
  const issuedA = await fx.authority.issueSelection({ actorId: "editor-a", target: fx.targets.cover });
  assert.equal(issuedA.ok, true);
  const switched = await fx.postJson("/read-field", {
    site: SITE_ID,
    actor: "editor-b",
    selectionToken: issuedA.selectionToken,
    target: fx.targets.cover,
  });
  assert.equal(switched.status, 403);
  assert.equal(switched.body.reason, "restricted");

  // 3. TOCTOU revocation after MCP read blocks disclosure.
  fx.setRevokeOnAfterTool(true);
  const toctou = await fx.postJson("/read-field", {
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: issuedA.selectionToken,
    target: fx.targets.cover,
  });
  assert.equal(toctou.status, 403);
  assert.equal(toctou.body.value, undefined);
  fx.setRevokeOnAfterTool(false);

  // 4. Stale revision after editing the entry returns 409; fresh selection succeeds.
  const refreshedTarget = await fx.updateTitle("pages", fx.targets.cover, "Issue 01: Winter Light");
  const staleRead = await fx.postJson("/read-field", {
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: issuedA.selectionToken,
    target: fx.targets.cover,
  });
  assert.equal(staleRead.status, 409);
  assert.equal(staleRead.body.error, "STALE_TARGET");

  const freshA = await fx.authority.issueSelection({ actorId: "editor-a", target: refreshedTarget });
  assert.equal(freshA.ok, true);
  const freshRead = await fx.postJson("/read-field", {
    site: SITE_ID,
    actor: "editor-a",
    selectionToken: freshA.selectionToken,
    target: refreshedTarget,
  });
  assert.equal(freshRead.status, 200);
  assert.equal(freshRead.body.value, "Issue 01: Winter Light");

  // 5. Explicit revocation invalidates token immediately.
  assert.equal(await fx.authority.revokeSelection(freshA.selectionToken), true);
  const revokedRead = await fx.postJson("/authorize", {
    site: SITE_ID,
    actor: "editor-a",
    phase: "result",
    selectionToken: freshA.selectionToken,
    target: refreshedTarget,
  });
  assert.equal(revokedRead.status, 403);
});

test("constructor rejects non-function permission callbacks", () => {
  const selections = createSelectionStore();
  const base = {
    siteId: SITE_ID,
    resolveActor: () => null,
    selections,
    callContentGet: async () => ({ ok: false, status: 403, code: "FORBIDDEN" }),
  };

  for (const invalid of [null, "yes", 1, {}]) {
    assert.throws(() => createSelectedTitleAuthority({ ...base, canReadTitle: invalid }), TypeError);
    assert.throws(() => createSelectedTitleAuthority({ ...base, checkSelection: invalid }), TypeError);
  }
});

test("async, non-boolean, and throwing permission checks fail closed at issuance, authorize, and read-field", async () => {
  const target = { collection: "pages", id: "page_1", locale: "en", rev: "rev_1", field: "title" };
  const validActor = { id: "editor-a", role: Role.EDITOR, scopes: ["content:read"], active: true };
  const validData = { _rev: "rev_1", item: { id: "page_1", locale: "en", data: { title: "Saved Title" } } };

  const makePost = (authority) => async (path, body) => {
    const res = await authority.handleRequest(new Request(`https://emdash-site.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    const text = await res.text();
    assert.doesNotMatch(text, /boom|secret|sel_/i);
    return { status: res.status, body: JSON.parse(text) };
  };

  for (const [label, canReadImpl] of [
    ["async false", async () => false],
    ["truthy string", async () => "yes"],
    ["truthy number", async () => 1],
    ["truthy object", async () => ({})],
    ["sync truthy string", () => "yes"],
    ["rejecting promise", async () => { throw new Error("boom secret canRead"); }],
    ["sync throw", () => { throw new Error("boom secret sync"); }],
  ]) {
    let reads = 0;
    let stored = 0;
    const baseStore = createSelectionStore();
    const selections = {
      get: (t) => baseStore.get(t),
      set: (t, r) => { stored += 1; return baseStore.set(t, r); },
      delete: (t) => baseStore.delete(t),
    };
    let allowCanRead = false;
    const authority = createSelectedTitleAuthority({
      siteId: SITE_ID,
      resolveActor: () => validActor,
      selections,
      canReadTitle: (actor) => (allowCanRead ? Promise.resolve(true) : canReadImpl(actor)),
      callContentGet: async () => {
        reads += 1;
        return { ok: true, data: validData };
      },
    });
    const postJson = makePost(authority);

    const deniedIssue = await authority.issueSelection({ actorId: "editor-a", target });
    assert.deepEqual(deniedIssue, { ok: false, status: 403, code: "FORBIDDEN", reason: "restricted" }, `issue ${label}`);
    assert.equal(reads, 0, `issue zero reads ${label}`);
    assert.equal(stored, 0, `issue zero store ${label}`);

    allowCanRead = true;
    const issued = await authority.issueSelection({ actorId: "editor-a", target });
    assert.equal(issued.ok, true, `allow issue ${label}`);
    allowCanRead = false;

    for (const phase of ["start", "before_tool", "after_tool", "resume", "status", "result"]) {
      const deniedAuth = await postJson("/authorize", {
        site: SITE_ID,
        actor: "editor-a",
        phase,
        selectionToken: issued.selectionToken,
        target,
      });
      assert.equal(deniedAuth.status, 403, `authorize ${phase} ${label}`);
      assert.equal(deniedAuth.body.error, "FORBIDDEN", `authorize code ${phase} ${label}`);
    }
    const deniedRead = await postJson("/read-field", {
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: issued.selectionToken,
      target,
    });
    assert.equal(deniedRead.status, 403, `read-field ${label}`);
    assert.equal(deniedRead.body.error, "FORBIDDEN", `read-field code ${label}`);
    assert.equal(deniedRead.body.value, undefined, `read-field no leak ${label}`);
  }

  for (const [label, checkImpl] of [
    ["async false", async () => false],
    ["truthy string", async () => "yes"],
    ["truthy number", () => 1],
    ["truthy object", async () => ({})],
    ["rejecting promise", async () => { throw new Error("boom secret check"); }],
    ["sync throw", () => { throw new Error("boom secret check sync"); }],
  ]) {
    let reads = 0;
    let stored = 0;
    const seen = [];
    const baseStore = createSelectionStore();
    const selections = {
      get: (t) => baseStore.get(t),
      set: (t, r) => { stored += 1; return baseStore.set(t, r); },
      delete: (t) => baseStore.delete(t),
    };
    let allowCheck = false;
    const authority = createSelectedTitleAuthority({
      siteId: SITE_ID,
      resolveActor: () => validActor,
      selections,
      canReadTitle: async () => true,
      checkSelection: (input) => {
        seen.push(input);
        return allowCheck ? Promise.resolve(true) : checkImpl(input);
      },
      callContentGet: async () => {
        reads += 1;
        return { ok: true, data: validData };
      },
    });
    const postJson = makePost(authority);

    const deniedIssue = await authority.issueSelection({ actorId: "editor-a", target });
    assert.deepEqual(deniedIssue, { ok: false, status: 403, code: "FORBIDDEN", reason: "restricted" }, `check issue ${label}`);
    assert.equal(reads, 0, `check issue zero reads ${label}`);
    assert.equal(stored, 0, `check issue zero store ${label}`);
    assert.equal(seen[0].phase, "start", `check issue phase ${label}`);
    assert.equal(seen[0].selectionToken, null, `check issue token ${label}`);

    allowCheck = true;
    const issued = await authority.issueSelection({ actorId: "editor-a", target });
    assert.equal(issued.ok, true, `check allow issue ${label}`);
    allowCheck = false;

    for (const phase of ["start", "before_tool", "after_tool", "resume", "status", "result"]) {
      const deniedAuth = await postJson("/authorize", {
        site: SITE_ID,
        actor: "editor-a",
        phase,
        selectionToken: issued.selectionToken,
        target,
      });
      assert.equal(deniedAuth.status, 403, `check authorize ${phase} ${label}`);
      assert.equal(deniedAuth.body.error, "FORBIDDEN", `check authorize code ${phase} ${label}`);
    }
    const deniedRead = await postJson("/read-field", {
      site: SITE_ID,
      actor: "editor-a",
      selectionToken: issued.selectionToken,
      target,
    });
    assert.equal(deniedRead.status, 403, `check read-field ${label}`);
    assert.equal(deniedRead.body.error, "FORBIDDEN", `check read-field code ${label}`);
  }

  // Throwing resolveActor, selections.get, and callContentGet fail closed with no error leak.
  let throwActor = true;
  let throwGet = false;
  let throwRead = false;
  let actorOverride = validActor;
  const backing = createSelectionStore();
  const guarded = createSelectedTitleAuthority({
    siteId: SITE_ID,
    resolveActor: async () => {
      if (throwActor) throw new Error("boom secret actor");
      return actorOverride;
    },
    selections: {
      get: async (t) => {
        if (throwGet) throw new Error("boom secret store");
        return backing.get(t);
      },
      set: (t, r) => backing.set(t, r),
      delete: (t) => backing.delete(t),
    },
    callContentGet: async () => {
      if (throwRead) throw new Error("boom secret mcp");
      return { ok: true, data: validData };
    },
    canReadTitle: async () => true,
  });
  const postGuarded = makePost(guarded);

  assert.equal((await guarded.issueSelection({ actorId: "editor-a", target })).status, 403);
  throwActor = false;

  // Missing scopes array fails closed instead of throwing during spread.
  actorOverride = { id: "editor-a", role: Role.EDITOR };
  assert.equal((await guarded.issueSelection({ actorId: "editor-a", target })).status, 403);
  actorOverride = validActor;

  const okSel = await guarded.issueSelection({ actorId: "editor-a", target });
  assert.equal(okSel.ok, true);

  throwGet = true;
  assert.equal((await postGuarded("/authorize", { site: SITE_ID, actor: "editor-a", phase: "resume", selectionToken: okSel.selectionToken, target })).status, 403);
  throwGet = false;

  throwRead = true;
  assert.equal((await postGuarded("/authorize", { site: SITE_ID, actor: "editor-a", phase: "resume", selectionToken: okSel.selectionToken, target })).status, 403);
  assert.equal((await postGuarded("/read-field", { site: SITE_ID, actor: "editor-a", selectionToken: okSel.selectionToken, target })).status, 403);
});

test("post-read authorize phases revalidate live role, selection, revision, locale, and field", async () => {
  const target = { collection: "pages", id: "page_1", locale: "en", rev: "rev_1", field: "title" };
  let actor = { id: "editor-a", role: Role.EDITOR, scopes: ["content:read"], active: true };
  let mcpResponse = { ok: true, data: { _rev: "rev_1", item: { id: "page_1", locale: "en", data: { title: "Saved" } } } };
  let revokeAfterCall = false;
  let calls = 0;

  const selections = createSelectionStore();
  const authority = createSelectedTitleAuthority({
    siteId: SITE_ID,
    resolveActor: async (id) => (actor && actor.id === id ? actor : null),
    selections,
    callContentGet: async () => {
      calls += 1;
      const result = mcpResponse;
      if (revokeAfterCall) {
        actor = { id: "editor-a", role: Role.EDITOR, scopes: [], active: true };
      }
      return result;
    },
  });

  const postJson = async (path, body) => {
    const res = await authority.handleRequest(new Request(`https://emdash-site.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };

  const issued = await authority.issueSelection({ actorId: "editor-a", target });
  assert.equal(issued.ok, true);

  // Allow path across all authorize phases and read-field.
  for (const phase of ["start", "before_tool", "after_tool", "resume", "status", "result"]) {
    const ok = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(ok.status, 200, `allow ${phase}`);
  }
  const readOk = await postJson("/read-field", { site: SITE_ID, actor: "editor-a", selectionToken: issued.selectionToken, target });
  assert.equal(readOk.status, 200);
  assert.equal(readOk.body.value, "Saved");

  // Edit during pause (_rev changed) -> 409 STALE_TARGET on after_tool, resume, status, result, and read-field.
  mcpResponse = { ok: true, data: { _rev: "rev_2", item: { id: "page_1", locale: "en", data: { title: "Edited" } } } };
  for (const phase of ["after_tool", "resume", "status", "result"]) {
    const stale = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(stale.status, 409, `stale ${phase}`);
    assert.equal(stale.body.error, "STALE_TARGET", `stale code ${phase}`);
  }
  assert.equal((await postJson("/read-field", { site: SITE_ID, actor: "editor-a", selectionToken: issued.selectionToken, target })).status, 409);

  // Locale mismatch during pause -> 409 STALE_TARGET.
  mcpResponse = { ok: true, data: { _rev: "rev_1", item: { id: "page_1", locale: "fr", data: { title: "Titre" } } } };
  for (const phase of ["after_tool", "resume", "status", "result"]) {
    const localeMismatch = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(localeMismatch.status, 409, `locale ${phase}`);
    assert.equal(localeMismatch.body.error, "STALE_TARGET", `locale code ${phase}`);
  }
  assert.equal((await postJson("/read-field", { site: SITE_ID, actor: "editor-a", selectionToken: issued.selectionToken, target })).status, 409);

  // Field removed during pause -> 422 MISSING_FIELD.
  mcpResponse = { ok: true, data: { _rev: "rev_1", item: { id: "page_1", locale: "en", data: {} } } };
  for (const phase of ["after_tool", "resume", "status", "result"]) {
    const missing = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(missing.status, 422, `missing ${phase}`);
    assert.equal(missing.body.error, "MISSING_FIELD", `missing code ${phase}`);
  }
  assert.equal((await postJson("/read-field", { site: SITE_ID, actor: "editor-a", selectionToken: issued.selectionToken, target })).status, 422);

  // Entry deleted during pause -> 409 STALE_TARGET.
  mcpResponse = { ok: false, status: 409, code: "STALE_TARGET" };
  for (const phase of ["after_tool", "resume", "status", "result"]) {
    const deleted = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(deleted.status, 409, `deleted ${phase}`);
    assert.equal(deleted.body.error, "STALE_TARGET", `deleted code ${phase}`);
  }

  // Post-read TOCTOU revocation takes precedence over STALE_TARGET (zero oracle).
  revokeAfterCall = true;
  const revokedAfter = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase: "resume", selectionToken: issued.selectionToken, target });
  assert.equal(revokedAfter.status, 403);
  assert.equal(revokedAfter.body.error, "FORBIDDEN");
  revokeAfterCall = false;

  // Role downgrade during pause -> 403 FORBIDDEN without calling content_get.
  actor = { id: "editor-a", role: Role.AUTHOR, scopes: ["content:read"], active: true };
  const callsBeforeDowngrade = calls;
  for (const phase of ["after_tool", "resume", "status", "result"]) {
    const downgraded = await postJson("/authorize", { site: SITE_ID, actor: "editor-a", phase, selectionToken: issued.selectionToken, target });
    assert.equal(downgraded.status, 403, `downgrade ${phase}`);
  }
  assert.equal(calls, callsBeforeDowngrade);
});
