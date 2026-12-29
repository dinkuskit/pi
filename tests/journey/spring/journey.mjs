import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { Role } from "@emdash-cms/auth";
import { withStore } from "../store.mjs";
import { previewProbe } from "./preview.mjs";
import { editor, rival, assets, attach, collection, data, mcp, seed, slug, titles } from "./site.mjs";

const output = process.argv[2] ?? "runs/spring";
await mkdir(output, { recursive: true });
const files = await assets();
const instruction = "Make this title clearer and more concise.";
const origin = "https://merchant.test";
const panelName = "Change this… · Page title";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const title = page => page.getByRole("textbox", { name: "Title", exact: true });
const navigation = (collection, id) => `${origin}/_emdash/admin/content/${collection}/${id}`;
let spring, runtime, replay, typedAt;
let turns = 0, loads = 0;
const autosaves = [], statuses = [];
const current = async () => data(await runtime.handleContentGet("pages", spring.id));
async function versions(expected) {
  const { item } = await current();
  assert.equal(item.liveRevisionId, spring.live);
  assert.ok(item.draftRevisionId && item.draftRevisionId !== spring.live);
  for (const [id, value] of [[spring.pin, titles.pin], [spring.live, titles.live], [item.draftRevisionId, expected]]) {
    const revision = data(await runtime.handleRevisionGet(id)).item;
    assert.ok(revision.entryId === spring.id && revision.collection === "pages" && revision.data.title === value);
    if (spring.publications.has(id)) assert.ok(isDeepStrictEqual(revision.data, spring.publications.get(id)));
  }
  assert.ok(item.data.title === expected && item.liveData.title === titles.live);
  assert.ok(item.data.summary === "An unselected field");
}
async function offline(payload) {
  turns++;
  const prompt = JSON.parse(payload.prompt);
  assert.ok(Object.keys(prompt).sort().join() === "instruction,title" && prompt.title === titles.typing && prompt.instruction === instruction);
  assert.ok(!payload.docsLookup && !/spring|summary|pages|merchant/i.test(payload.system));
  await versions(titles.saved);
  return { reply: titles.suggestion };
}
async function observe(event) {
  const { params, status, request, response, start, method } = event;
  if (params.extensionId) {
    const input = await request.clone().json();
    statuses.push(status);
    if (input.type === "panel_load") {
      loads++;
      assert.ok(!Object.hasOwn(input, "draft"));
    } else {
      assert.equal(params.extensionId, "pi-page-title");
      assert.deepEqual(Object.keys(input.draft.fields), ["title"]);
      if (input.type === "form_submit" && !replay) replay = event.replay;
    }
    if (status === 200) assert.ok(!(await response.json()).data.patch);
  } else if (params.id && method === "PUT") {
    const body = await request.json();
    assert.ok(body.skipRevision && body._rev && !body.status);
    assert.equal(status, 200);
    autosaves.push(Math.round(start - typedAt));
  }
}
async function shot(page, name, focus) {
  if (focus) await focus.evaluate(element => element.scrollIntoView({ block: "end" }));
  await page.screenshot({ path: `${output}/${name}.png`, animations: "disabled", maskColor: "#d5d9df", mask: [
    page.getByText(editor.name, { exact: true }), page.getByRole("textbox", { name: /Summary/ }),
  ] });
}

await withStore(offline, async store => {
  runtime = store.runtime;
  const key = "exhibitions";
  assert.ok(!(await mcp(runtime, editor, "schema_list_collections", {})).items.some(c => c.slug === key));
  await collection(runtime, key, "Exhibition");
  for (const [name, path] of [["Gallery cover", slug], ["Poster", "poster"]]) {
    data(await runtime.handleContentCreate(key, { slug: path, data: { title: name }, status: "published" }));
  }
  const discovered = (await mcp(runtime, editor, "schema_list_collections", {})).items;
  const exhibition = discovered.find(c => c.slug === key);
  const pages = discovered.find(c => c.slug === "pages");
  assert.ok(exhibition?.id && pages?.id && exhibition.id !== pages.id);
  assert.equal(await mcp(runtime, editor, "content_list", { collection: key }, ["schema:read"]), null);
  const { items } = await mcp(runtime, editor, "content_list", { collection: key });
  assert.deepEqual(items.map(item => item.data.title).sort(), ["Gallery cover", "Poster"]);
  assert.ok(items.some(item => item.slug === slug && item.id !== spring.id));
  assert.ok(!runtime.getPluginEditorExtension(store.pluginId, "panel", "pi-page-title", key));
  assert.ok(!runtime.getPluginEditorExtension(store.pluginId, "panel", "pi-draft-assistant", key));
  assert.ok(!runtime.getPluginEditorExtension(store.pluginId, "panel", "pi-assistant", key).extension.draft);
  await versions(titles.saved);
  const browser = await chromium.launch({ args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
  const open = async user => {
    const page = await browser.newPage({ viewport: { width: 1366, height: 960 }, hasTouch: true });
    page.setDefaultTimeout(5000);
    await attach(page, files, runtime, user, observe);
    await page.goto(navigation("pages", spring.id));
    return page;
  };
  const actor = { ...editor };
  const page = await open(actor);
  const action = name => button(page, name);
  const select = action("Use current title");
  const send = action("Send");
  const discard = action("Discard");
  const ask = page.getByRole("textbox", { name: "What should change?" });
  const refused = page.getByText("Plugin panel unavailable.");
  try {
    await title(page).waitFor();
    assert.ok(await title(page).inputValue() === titles.saved);
    assert.ok(loads === 0 && turns === 0);
    typedAt = performance.now();
    await title(page).fill(titles.typing);
    await action(panelName).press("Enter");
    await select.waitFor();
    assert.ok(loads === 1 && !turns);
    await shot(page, "01-load", select);
    await select.press("Enter");
    await ask.waitFor();
    assert.equal(await ask.inputValue(), instruction);
    await shot(page, "02-before", discard);
    assert.equal(turns, 0);
    await send.press("Enter");
    await page.getByText(titles.suggestion, { exact: true }).waitFor();
    await shot(page, "03-after", discard);
    assert.equal(await page.getByRole("button", { name: /Apply|Approve/ }).count(), 0);
    assert.ok(await title(page).inputValue() === titles.typing);
    assert.ok(turns === 1 && !autosaves.length);
    const repeated = await replay(runtime);
    assert.match((await repeated.json()).data.blocks[0].title, /Request completed/);
    await discard.tap();
    await page.getByText("Discarded", { exact: true }).waitFor();
    await shot(page, "04-discard", select);
    await versions(titles.saved);
    await page.waitForResponse(r => r.request().method() === "PUT");
    await versions(titles.typing);
    assert.ok(autosaves.length === 1 && autosaves[0] >= 1900);
    await page.getByText("Discarded", { exact: true }).waitFor({ state: "hidden" });
    await select.tap();
    await title(page).fill("A changed title");
    await ask.fill(instruction);
    await send.tap();
    await page.getByText(/Title changed/).waitFor();
    assert.equal(await ask.inputValue(), instruction);
    assert.equal(turns, 1);
    await shot(page, "05-stale-value", select);
    await title(page).fill(titles.typing);
    await select.tap();
    await ask.fill(instruction);
    actor.role = Role.SUBSCRIBER;
    await send.tap();
    await refused.waitFor();
    assert.equal(statuses.at(-1), 403);
    assert.equal(await ask.count(), 0);
    await shot(page, "06-revoked", action("Retry"));
    actor.role = Role.EDITOR;
    await page.reload();
    await action(panelName).click();
    await select.click();
    await ask.fill(instruction);
    const other = await open(rival);
    await button(other, "Take over").click();
    typedAt = performance.now();
    await title(other).fill("The other editor’s title");
    await other.waitForResponse(r => r.request().method() === "PUT");
    await versions("The other editor’s title");
    await send.click();
    await refused.waitFor();
    assert.equal(statuses.at(-1), 409);
    assert.equal(await ask.count(), 0);
    await shot(page, "07-stale-version", action("Retry"));
    await other.close();
    await page.close();
    runtime = await store.restart();
    await versions("The other editor’s title");
    assert.equal((await replay(runtime)).status, 409);
    assert.equal(turns, 1);
    const picker = await browser.newPage();
    await attach(picker, files, runtime, editor, observe);
    // Explicit selection in a fixture-only picker, never a guessed "cover".
    await picker.setContent(`<style>body { margin: 4rem; font: 18px system-ui } a { display:block; padding: 12px 0 }</style>
      <p>Spring issue · local saved entries</p><h1>Which cover do you mean?</h1>`);
    for (const schema of [pages, exhibition]) {
      const fresh = await mcp(runtime, editor, "schema_get_collection", { slug: schema.slug });
      assert.equal(fresh.id, schema.id);
      const list = await mcp(runtime, editor, "content_list", { collection: schema.slug });
      for (const item of list.items) await picker.evaluate(({ href, label }) => {
        const link = document.createElement("a");
        link.href = href;
        link.textContent = label;
        document.body.append(link);
      }, { href: navigation(schema.slug, item.id), label: `${schema.label} · ${item.data.title} · ${item.slug}` });
    }
    await shot(picker, "08-which");
    await picker.getByRole("link", { name: /Exhibitions · Gallery cover/ }).click();
    await button(picker, "Pi Assistant").click();
    await picker.getByText(/disabled for the/).waitFor();
    assert.ok(await title(picker).inputValue() === "Gallery cover");
    assert.equal(await button(picker, panelName).count(), 0);
    await shot(picker, "09-gallery", picker.getByText(/disabled for the/));
    const previewChecks = await previewProbe(browser, runtime, spring, output);
    await versions("The other editor’s title");
    assert.equal(turns, 1);
    assert.equal(autosaves.length, 2);
    const report = { turns, loads, autosaves, statuses, publishedVersionsPreserved: true,
      providers: [], modelFixture: "fixture/offline", patch: false, previewChecks };
    await writeFile(`${output}/result.json`, JSON.stringify(report, null, 2));
    console.log(report);
  } finally { await browser.close(); }
}, { offlineEditor: true, beforeInstall: async runtime => {
  spring = await seed(runtime, async pin => {
    await writeFile(`${output}/first-publication.json`, JSON.stringify(pin, null, 2));
  });
} });
