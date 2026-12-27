// Run from tests/journey. No production URL, login or model is required by default.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { chromium } from "@playwright/test";
import { applySeed, ContentRepository, PluginStorageRepository, RevisionRepository } from "emdash";
import { Role } from "@emdash-cms/auth";
import { transform } from "@astrojs/compiler-rs";
import { experimental_AstroContainer } from "astro/container";
import { headlineProposals } from "../../host/headlines.mjs";
import { homeHeadlines } from "../../host/home.mjs";
import { withStore } from "./store.mjs";

const [canvasRoot, workspaceRoot, templateRoot, mode] = process.argv.slice(2);
assert.ok(canvasRoot && workspaceRoot && templateRoot);
assert.ok(!mode || mode === "--live-pi");
const file = (root, name) => pathToFileURL(resolve(root, name));
const source = (root, path) => readFile(file(root, "src/" + path), "utf8");
const { canvas } = await import(file(canvasRoot, "src/index.js"));
const { comparison } = await import(file(canvasRoot, "src/board/session.js"));
const { workspace } = await import(file(workspaceRoot, "src/index.js"));
const opener = "store-home-opener";
const name = "HomeOpener.astro";
const fixture = (path) => readFile(file(templateRoot, "starter/" + path), "utf8");
const out = mode ? "runs/live" : "runs/offline";
await mkdir(out, { recursive: true });
const { version, collections, content, blockTypes } = JSON.parse(await fixture("seed/seed.json"));
const home = content.pages.find((row) => row.slug === "home");
const block = home.data.layout.find((b) => b._key === opener);
assert.ok(block?.headline);
const { css, code } = await transform(await fixture("src/features/store-shell/blocks/" + name), {
  filename: name,
  internalURL: "astro/compiler-runtime",
  resolvePath: (path) => path,
});
await writeFile(out + "/opener.mjs", code.replace(/^import "HomeOpener\.astro\?astro&type=style.*$/gm, ""));
const { default: Opener } = await import("./" + out + "/opener.mjs");
const astro = await experimental_AstroContainer.create();
const styles = [
  css.join("\n"),
  await source(canvasRoot, "editor.css"),
  await source(canvasRoot, "board/view.css"),
  await source(workspaceRoot, "projects.css"),
].join("\n");
const client = [
  await source(canvasRoot, "editor.js"),
  await source(canvasRoot, "board/view.js"),
  await source(workspaceRoot, "projects.js"),
].join("\n");
const html = (body) =>
  '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
  styles +
  `body{margin:0;color:#172a31;background:#faf9f6;font:16px/1.45 system-ui;--store-bg:#fcfbf6;--store-ink:#172a31;--store-accent:#924527;--store-surface:#fff;--store-ink-border:#233439;--store-surface-subtle:#fff3e6;--font-mono:monospace;--dinkus-action-background:#233439;--dinkus-action-color:#fff}
 [data-frame],[data-workspace]{padding:14px 18px} [hidden]{display:none!important}
 [data-frame]>small{display:block;margin:12px 0;font-weight:650} [data-home-opener]{margin-top:0}
 #ask,#review{padding:12px 18px;background:#fff;border-top:1px solid #dedfd8}
 #review button,#ask button{background:#173835;color:white;border:0;border-radius:8px;padding:14px 18px;font-weight:650}
 </style>` +
  body +
  "</html>";
async function render(value) {
  const body = await astro.renderToString(Opener, { props: { index: 0, value } });
  return '<div data-canvas-block="store-home-opener">' + body + "</div>";
}

let calls = 0,
  receipt;
const turn = async (data) => {
  assert.equal(++calls, 1);
  assert.ok(data.prompt.endsWith(JSON.stringify(block.headline)));
  if (!mode) return { reply: "A small delight in every day", responseModel: data.model };
  const { liveReply } = await import("./live.mjs");
  const answer = await liveReply(data);
  receipt = answer.receipt;
  return { reply: answer.reply, responseModel: receipt.observed };
};

await withStore(turn, async ({ db, suggest, disconnect, pluginId, checksum }) => {
  await applySeed(
    db,
    {
      version,
      collections: collections.filter((c) => c.slug === "pages"),
      blockTypes,
      content: { pages: [home] },
    },
    { includeContent: true },
  );
  const pages = new ContentRepository(db),
    revisions = new RevisionRepository(db);
  const entry = await pages.findBySlug("pages", "home");
  const live = () => pages.findById("pages", entry.id);
  const storeId = "demo";
  const user = { id: "merchant", name: "Mira", storeId, role: Role.EDITOR };
  await db
    .insertInto("users")
    .values({ id: user.id, email: "merchant@example.test", role: user.role, email_verified: 1 })
    .execute();
  let entryRights = true,
    projectRights = true,
    proposalRights = true,
    offline = false;
  const member = () => (entryRights ? user : null);
  const port = (extra = {}) =>
    canvas({ db, storeId, entryId: entry.id, actor: member, coEditing: false, ...extra });
  const reader = port(),
    initial = await reader.open(),
    design = initial.resource;
  const original = await live();
  const data = async (ref) => (await revisions.findById(ref.revision)).data;
  const baseData = await data(design);
  const unchanged = async () => {
    assert.equal((await live()).liveRevisionId, original.liveRevisionId);
    assert.equal((await live()).draftRevisionId, original.draftRevisionId);
  };
  assert.equal(initial.headline, block.headline);
  assert.notEqual(baseData.title, block.headline);
  const piOptions = () => ({
    storeId,
    actorId: user.id,
    storage: new PluginStorageRepository(db, "merchant", "pi-proposals", []),
    authorize: async () => proposalRights && projectRights && entryRights,
    open: (ref) => reader.open(ref),
    suggest: offline ? undefined : suggest,
  });
  const proposals = () => headlineProposals(piOptions());
  let linkFailure = false;
  const projects = workspace({
    storeId,
    storage: new PluginStorageRepository(db, "merchant", "projects", []),
    authorize: async () => projectRights,
    resolve: async (ref) => {
      try {
        if (ref.kind === "proposal") await proposals().get(ref);
        else await reader.open(ref);
        return true;
      } catch {
        return false;
      }
    },
    resolveSaved: async (id) => {
      if (linkFailure) {
        linkFailure = false;
        throw Error("Interrupted link");
      }
      return reader.outcome(id);
    },
  });
  const projectId = await projects.create("Home refresh");
  await projects.add(projectId, design);
  const host = () => homeHeadlines({ ...piOptions(), projectId, projects, reader });
  let ref, choice;
  const browser = await chromium.launch();
  try {
    async function device(width, height) {
      const context = await browser.newContext({
        viewport: { width, height },
        isMobile: width < 500,
        hasTouch: width < 500,
        offline: true,
      });
      const page = await context.newPage();
      await page.route("**/*", (r) => r.abort());
      page.setDefaultTimeout(8500);
      return page;
    }
    const phone = await device(390, 844);
    const laptop = await device(1366, 900);
    const snap = (page, key) => page.screenshot({ path: out + "/" + key + ".png", fullPage: true });
    await phone.setContent(
      html(
        "<section data-frame><small>Home refresh · Headline</small>" +
          (await render(block)) +
          '</section><section id="ask"><button>Ask Pi for an alternative</button></section><section id="review" hidden><b>Pi proposal</b><p></p><button>Approve proposal</button></section>',
      ),
    );
    await phone.exposeFunction("ask", async () => {
      ref = await host().propose(design, initial.base);
      await host().link(ref);
      return (await proposals().get(ref)).headline;
    });
    await phone.exposeFunction("approve", () => host().review(ref, "approved"));
    await phone.addScriptTag({
      content: `
      const askButton=document.querySelector("#ask button"),panel=document.querySelector("#review");
      askButton.onclick=async()=>{
        askButton.disabled=true;
        panel.querySelector("p").textContent=await window.ask();
        askButton.hidden=true;panel.hidden=false;
      };
      panel.querySelector("button").onclick=async event=>{
        await window.approve();event.target.textContent="Reviewed";
      };`,
    });
    await phone.getByText("Ask Pi for an alternative").tap();
    await phone.getByText("Approve proposal").waitFor({ timeout: 32000 });
    await unchanged();
    await assert.rejects(host().option(ref, "Option B"));
    await snap(phone, "proposal");
    await phone.getByText("Approve proposal").tap();
    await phone.getByText("Reviewed", { exact: true }).waitFor();
    await unchanged();
    const reviewed = await proposals().get(ref);
    assert.equal(reviewed.review.decision, "approved");
    await disconnect();
    offline = true;
    assert.deepEqual(await proposals().get(ref), reviewed);
    choice = await host().option(ref, "Option B");
    assert.equal(choice.headline, reviewed.headline);
    console.log("Reviewed and recovered after disconnect", ref.id);
    const human = {
      id: "human",
      label: "Option A",
      by: user.name,
      headline: "Simple things, made to last",
      target: choice.target,
    };
    const options = [human, choice];
    const pair = { resource: design, base: initial.base, options };
    const sync = comparison({ db, pair });
    const previews = new Map();
    for (const option of options)
      previews.set(option.id, html(await render({ ...block, headline: option.headline })));
    async function syncBoard(change) {
      const session = await sync(async () => {
        await projects.open(projectId, design);
        await projects.open(projectId, ref);
        return member();
      }, change);
      return { ...session, cards: session.cards.map((c) => ({ ...c, preview: previews.get(c.id) })) };
    }
    const resolveOption = async (id) => {
      await projects.open(projectId, design);
      if (id === human.id) return human;
      if (id === ref.id) return host().option(ref, "Option B");
      throw Error("Unknown option");
    };
    const editor = port({ resolveOption });
    const room = port({ resolveOption, coEditing: true });
    const blocked = await room.reviewOption(initial.base, ref.id);
    assert.equal(blocked.proposalOnly, true);
    await assert.rejects(room.save(blocked), /native editor/);
    const reviewedOption = await editor.reviewOption(initial.base, ref.id);
    proposalRights = false;
    await assert.rejects(editor.save(reviewedOption));
    await assert.rejects(proposals().get(ref));
    proposalRights = true;
    entryRights = false;
    await assert.rejects(editor.reviewOption(initial.base, ref.id));
    entryRights = true;
    await unchanged();

    const preview =
      "<section data-frame hidden><small>Home refresh · Headline</small><main data-canvas>" +
      (await render(block)) +
      "</main></section>";
    const projectRoot = "<section data-workspace></section>";
    await phone.setContent(html('<div id="board"></div>' + preview + projectRoot));
    await phone.exposeFunction("syncBoard", syncBoard);
    const rpc = async (page, api, names) => {
      const bindings = [];
      for (const name of names) {
        await page.exposeFunction("call_" + name, (...args) => api[name](...args));
        bindings.push(name + ":window.call_" + name);
      }
      return "{" + bindings.join(",") + "}";
    };
    const contentPort = await rpc(phone, editor, ["open", "review", "reviewOption", "save", "outcome"]);
    const projectPort = await rpc(phone, projects, ["list", "attachSaved", "create", "remove"]);
    await phone.addScriptTag({
      type: "module",
      content:
        client +
        `
      const board=document.querySelector("#board"), frame=document.querySelector("[data-frame]");
      const projects=document.querySelector("[data-workspace]");
      const edit=await mountEditor(frame.querySelector("main"),${contentPort},undefined,
        (saved,reviewId)=>{frame.hidden=true;return mountSavedDesign(projects,${projectPort},reviewId)});
      const close=mountBoard(board,window.syncBoard,async id=>{
        if (!await edit.previewOption(id))return false;
        close();board.hidden=true;frame.hidden=false;
      });`,
    });
    await phone.getByText("Connected", { exact: true }).waitFor();
    await phone.getByText("Compare", { exact: true }).tap();
    await phone.locator(".board.comparing").waitFor();
    await phone.frameLocator('iframe[title="Option B"]').getByText(choice.headline, { exact: true }).waitFor();
    await snap(phone, "board");
    projectRights = false;
    await phone.getByText("Disconnected · retrying").waitFor();
    assert.equal(await phone.locator("iframe").count(), 0);
    projectRights = true;
    await phone.getByRole("button", { name: "Preview Option B" }).tap();
    const save = phone.getByRole("button", { name: "Save draft" });
    await save.waitFor();
    assert.equal(await phone.locator(".canvas-headline").textContent(), choice.headline);
    await unchanged();
    await snap(phone, "preview");
    await save.tap();
    await phone.getByText("Add saved Design to a project", { exact: true }).waitFor();
    const savedRevision = (await live()).draftRevisionId;
    assert.ok(savedRevision && savedRevision !== design.revision);
    const expected = structuredClone(baseData);
    expected.layout.find((v) => v._key === opener).headline = choice.headline;
    const saved = { ...design, revision: savedRevision };
    assert.deepEqual(await data(saved), expected);
    assert.equal((await revisions.findById(savedRevision)).authorId, user.id);
    linkFailure = true;
    await phone.getByRole("button", { name: "Add to project", exact: true }).tap();
    await phone.getByRole("button", { name: "Retry link" }).tap();
    await phone.getByText("Added to Home refresh").waitFor();
    assert.equal((await live()).draftRevisionId, savedRevision);
    await snap(phone, "linked");
    const seen = await projects.open(projectId, saved);
    assert.deepEqual(seen, saved);
    await assert.rejects(host().option(ref, "Option B"));
    await assert.rejects(editor.reviewOption(initial.base, ref.id));
    const projectReader = await rpc(laptop, projects, ["list", "open"]);
    await laptop.exposeFunction("readDesign", async (selected) => {
      const checked = await projects.open(projectId, selected);
      return reader.open(checked);
    });
    async function reopen(historical) {
      const value = (await data(saved)).layout.find((v) => v._key === opener);
      await laptop.setContent(
        html(
          projectRoot +
            "<section data-frame hidden><small>Home refresh · Headline</small><main data-canvas>" +
            (await render(value)) +
            "</main></section>",
        ),
      );
      await laptop.addScriptTag({
        type: "module",
        content:
          client +
          `
        const project=document.querySelector("[data-workspace]");
        project.addEventListener("resource-open",async event=>{
          await mountEditor(document.querySelector("[data-canvas]"),{open:window.readDesign},event.detail);
          document.querySelector("[data-frame]").hidden=false;
          window.lastOpened=event.detail;
        });
        await mountProjects(project,${projectReader});`,
      });
      await laptop.getByRole("button", { name: "Design · " + savedRevision.slice(-8) }).click();
      await laptop.locator(".canvas-headline").waitFor();
      assert.deepEqual(await laptop.evaluate(() => window.lastOpened), saved);
      assert.equal(await laptop.locator(".canvas-headline").textContent(), choice.headline);
      assert.equal(await laptop.locator(".canvas-headline").isDisabled(), historical);
      await snap(laptop, historical ? "history" : "laptop");
    }
    await reopen(false);
    const card = (await syncBoard()).cards.find((c) => c.id === ref.id);
    assert.equal((await syncBoard({ id: card.id, remove: true, version: card.version })).cards.length, 1);
    await projects.remove(projectId, ref);
    assert.deepEqual(await proposals().get(ref), reviewed);
    await assert.rejects(projects.open(projectId, ref));
    // The standalone editor still works with no model, board, project or MCP.
    const manual = port();
    const newer = await manual.save(await manual.review((await manual.open()).base, "A later human headline"));
    assert.notEqual(newer.revision, savedRevision);
    await reopen(true);
    assert.equal((await live()).liveRevisionId, original.liveRevisionId);
    assert.equal((await live()).draftRevisionId, newer.revision);
    assert.deepEqual(await data(saved), expected);
    assert.equal(calls, 1);
    const proof = {
      mode: mode ? "live" : "fixture",
      pluginId,
      checksum,
      calls,
      receipt,
      target: reviewed.target,
      proposal: ref.id,
      review: reviewed.review,
      headline: choice.headline,
      sha256: createHash("sha256").update(choice.headline).digest("hex"),
      saved,
      openedOnLaptop: seen,
      newer,
      liveRevision: (await live()).liveRevisionId,
      title: expected.title,
    };
    await writeFile(out + "/result.json", JSON.stringify(proof, null, 2));
    console.log("PASS", proof.mode, proof.proposal, savedRevision, proof.sha256);
  } finally {
    await browser.close();
  }
});
