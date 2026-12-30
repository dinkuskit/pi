// From tests/journey: node spring/continuity.mjs [ignored-output-dir]
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { withStore } from "../store.mjs";
import { assets, attach, data, editor, rival, seed, titles } from "./site.mjs";

const output = process.argv[2] ?? "runs/spring-continuity";
await mkdir(output, { recursive: true });
const files = await assets();
const origin = "https://merchant.test";
const button = (p, name) => p.getByRole("button", { name, exact: true });
const question = p => p.getByRole("textbox", { name: "What should change?" });
const title = p => p.getByRole("textbox", { name: "Title", exact: true });
const summary = p => p.getByRole("textbox", { name: /Summary/ });
const select = p => button(p, "Use current title");
const answer = "A city in bloom";
const marker = /Orchid17|Pêche68|Cedar94|Maple51|Birch31|Fir42|Lime53|春|🌱|e\u0301|Make this title clearer/u;
const trace = [];
const start = performance.now();
function record(event, details = {}) {
  trace.push({ ms: Math.round(performance.now() - start), event, ...details });
}
let spring, french, calls = 0, saves = 0, submits = 0, disclosures = 0, scanned = 0;
let expectedTitle, allowed = [], duringRefresh;
async function offline({ prompt }) {
  calls++;
  const parsed = JSON.parse(prompt);
  assert.deepEqual(Object.keys(parsed).sort(), ["instruction", "title"]);
  assert.ok(parsed.title === expectedTitle && allowed.includes(parsed.instruction));
  record("exact-offline-turn", { calls });
  if (allowed.length > 1) await wait(500);
  return { reply: answer };
}

await withStore(offline, async ({ runtime }) => {
  const browser = await chromium.launch({ args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
  const context = await browser.newContext({ viewport: { width: 1366, height: 1040 }, serviceWorkers: "block" });
  const intent = new Map();
  // Scan in memory only. Never save request URLs, bodies, headers or full traces.
  context.on("request", request => {
    const url = new URL(request.url());
    assert.equal(url.origin, origin);
    const body = request.postData() ?? "";
    const text = [request.url(), body, ...Object.values(request.headers())].join(" ");
    const hit = marker.test(text) || marker.test(decodeURIComponent(text.replace(/%(?![a-f\d]{2})/gi, "%25")));
    const panel = url.pathname.endsWith("/pi-page-title");
    const input = panel ? request.postDataJSON() : {};
    scanned++;
    if (input.type === "form_submit") {
      const page = request.frame().page();
      assert.ok(intent.has(page) && input.values.instruction === intent.get(page));
      assert.deepEqual(Object.keys(input.values), ["instruction"]);
      assert.ok(hit);
      intent.delete(page);
      submits++;
    } else if (hit) disclosures++;
    record("request", { method: request.method(), kind: input.type ?? "other", hit });
  });
  const actor = { ...editor };
  const open = async (page, id = spring.id) => {
    await page.goto(`${origin}/_emdash/admin/content/pages/${id}`);
    await button(page, "Change this… · Page title").press("Enter");
  };
  const newTab = async () => {
    const p = await context.newPage();
    p.setDefaultTimeout(8000);
    await attach(p, files, runtime, actor, async ({ params, method, status, request, response }) => {
      if (params.extensionId) {
        assert.equal(status, 200);
        const input = await request.json();
        const result = (await response.json()).data;
        assert.ok(!result.patch);
        // Only a brand-new selection can offer the static example.
        if (input.action_id !== "select_title" || input.value) assert.ok(!marker.test(JSON.stringify(result)));
        if (input.type === "panel_load") {
          assert.deepEqual(Object.keys(input), ["type"]);
          const form = result.blocks.find(b => b.type === "form");
          if (form) {
            assert.ok(!("initial_value" in form.fields[0]));
            assert.equal(form.fields[0].action_id, "instruction");
            assert.ok(!result.blocks.some(b => b.type === "section"));
            for (const old of Object.values(titles)) assert.ok(!JSON.stringify(result.blocks).includes(old));
            const item = data(await runtime.handleContentGet("pages", params.id)).item;
            assert.equal(result.blocks[0].text, `Page · Title · ${item.locale} · v${item.version} · ${item.id}`);
            assert.ok(!JSON.stringify(result.blocks).includes(item.data.title));
            if (duringRefresh) await duringRefresh(result.blocks);
          }
        } else assert.deepEqual(Object.keys(input.draft.fields), ["title"]);
      } else if (params.id && method === "PUT") {
        const update = await request.json();
        assert.ok(update.skipRevision && !update.status && status === 200);
        record("native-autosave", { saves: ++saves });
      }
    });
    await open(p);
    return p;
  };
  async function send(p, text) {
    assert.ok(await question(p).inputValue() === text);
    intent.set(p, text);
    await button(p, "Send").click();
  }
  async function shot(p, name) {
    await button(p, "Send").scrollIntoViewIfNeeded();
    await p.screenshot({ path: `${output}/${name}.png`, animations: "disabled", mask: [
      p.getByText(editor.name, { exact: true }), summary(p), question(p),
    ] });
  }
  try {
    const page = await newTab();
    const ask = question(page);
    const saved = async () => data(await runtime.handleContentGet("pages", spring.id)).item;
    await select(page).waitFor();
    expectedTitle = titles.typing;
    await title(page).fill(expectedTitle);
    await select(page).press("Enter");
    let words = "  Orchid17  🌱 春 e\u0301   ";
    let caret = 2;
    await ask.fill(words);
    const original = await ask.elementHandle();
    const intact = async () => {
      const state = await original.evaluate(el => ({ focused: document.activeElement === el,
        visible: !!el.getClientRects().length, selection: [el.selectionStart, el.selectionEnd], value: el.value }));
      assert.ok(state.visible && state.focused && state.value === words);
      assert.deepEqual(state.selection, [caret, caret]);
    };
    const initialSummary = await summary(page).inputValue();
    for (const [i, insertion] of [" Pêche68 ", "Cedar94  ", "Maple51 "].entries()) {
      if (i) await summary(page).fill(i === 1 ? "Temporary summary" : initialSummary);
      await ask.focus();
      await ask.evaluate((el, pos) => el.setSelectionRange(pos, pos), caret);
      await intact();
      const version = (await saved()).version + 1;
      const label = `Page · Title · en · v${version} · ${spring.id}`;
      // The installed handler has answered but the unmodified panel_load
      // response has not reached React. Type into the real focused input now.
      duringRefresh = async blocks => {
        assert.equal(blocks[0].text, label);
        await intact();
        await page.keyboard.insertText(insertion);
        words = words.slice(0, caret) + insertion + words.slice(caret);
        caret += insertion.length;
        await intact();
        record("typed-during-refresh", { version, caret });
      };
      await page.getByText(label, { exact: true }).waitFor();
      duringRefresh = null;
      await intact();
      assert.deepEqual([saves, calls, submits, disclosures], [i + 1, 0, 0, 0]);
      record("same-node-focused-exact", { version, caret });
      await shot(page, `retained-${i + 1}`);
    }
    await page.keyboard.type(" ");
    words = words.slice(0, caret) + " " + words.slice(caret);
    caret++;
    await intact();
    const blank = await newTab();
    assert.equal(await question(blank).inputValue(), "");
    await blank.close();
    record("new-tab-empty");
    allowed = [words];
    await send(page, words);
    await page.getByText(answer, { exact: true }).waitFor();
    assert.deepEqual([calls, submits], [1, 1]);
    await button(page, "Discard").click();

    await select(page).click();
    const second = "  Birch31   春  ";
    await ask.fill(second);
    expectedTitle = "Spring at the river";
    await title(page).fill(expectedTitle);
    await page.getByText(/If the title changed/).waitFor();
    await send(page, second);
    await page.getByText(/Title changed/).waitFor();
    assert.ok(await ask.inputValue() === second && calls === 1);
    record("changed-title-refused");
    await shot(page, "review");
    await select(page).click();
    await page.getByText("Title at selection", { exact: true }).waitFor();
    assert.ok(await ask.inputValue() === second && calls === 1);
    record("reselected-exact");
    allowed = [second];
    await send(page, second);
    await page.getByText(answer, { exact: true }).waitFor();
    assert.deepEqual([calls, submits], [2, 3]);
    await button(page, "Discard").click();

    await select(page).click();
    await ask.fill("Fir42");
    await open(page, french.id);
    await select(page).waitFor();
    await page.getByText(/Page · Title · fr ·/).waitFor();
    assert.equal(await ask.count(), 0);
    record("different-entry-locale-clear");
    await open(page);
    assert.equal(await ask.inputValue(), "");
    await ask.fill("Fir42");
    actor.id = rival.id;
    await select(page).click();
    await page.getByText("Title unavailable", { exact: true }).waitFor();
    assert.equal(await ask.count(), 0);
    record("changed-actor-clear");
    actor.id = editor.id;
    await open(page);
    assert.equal(await ask.inputValue(), "");
    await ask.fill("Fir42");
    await button(page, "Discard").click();
    await page.getByText("Discarded", { exact: true }).waitFor();
    assert.equal(await ask.count(), 0);
    assert.deepEqual([calls, submits, disclosures], [2, 3, 0]);
    record("discard-without-disclosure");
    await select(page).click();
    await ask.fill("Fir42");
    const other = await newTab();
    assert.equal(await question(other).inputValue(), "");
    await question(other).fill("Lime53");
    allowed = ["Fir42", "Lime53"];
    await Promise.all([send(page, allowed[0]), send(other, allowed[1])]);
    await Promise.all([page, other].map(p => question(p).waitFor({ state: "hidden" })));
    assert.equal((await page.getByText(answer, { exact: true }).count()) + (await other.getByText(answer, { exact: true }).count()), 1);
    assert.deepEqual([saves, submits, calls, disclosures, intent.size], [4, 5, 3, 0, 0]);
    record("parallel-tabs-one-answer");
    const item = await saved();
    assert.ok(item.data.title === expectedTitle && item.data.summary === initialSummary && item.liveRevisionId === spring.live);
    assert.deepEqual(item.liveData, spring.publications.get(spring.live));
    const result = { scanned, disclosures, saves, submits, calls, chromium: browser.version(), node: process.version };
    record("pass", result);
    console.log("PASS continuity", JSON.stringify(result));
  } finally {
    await browser.close();
    await writeFile(`${output}/filtered.json`, JSON.stringify(trace, null, 2));
  }
}, { offlineEditor: true, beforeInstall: async runtime => {
  spring = await seed(runtime);
  french = data(await runtime.handleContentCreate("pages", { slug: "printemps", locale: "fr", authorId: editor.id,
    data: { title: "Printemps" }, status: "draft" })).item;
} });
