// From tests/journey: node spring/autosave.mjs [ignored-output-dir]
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { withStore } from "../store.mjs";
import { assets, attach, data, editor, seed, titles } from "./site.mjs";

const output = process.argv[2] ?? "runs/spring-autosave";
await mkdir(output, { recursive: true });
const files = await assets();
const instruction = "Start with a verb and keep the season.";
const suggestion = "Discover Spring downtown";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const panel = page => button(page, "Change this… · Page title");
let spring, expected, uncertain, started, lastPrompt;
let sends = 0, calls = 0, saves = 0, loads = 0;
const trace = event => console.log(event, Math.round(performance.now() - started), "ms", { sends, calls, saves, loads });
async function turn(body) {
  calls++;
  lastPrompt = JSON.parse(body.prompt);
  trace("received");
  await wait(3200);
  trace("returned");
  return uncertain ? { status: "offline", reply: "" } : { reply: suggestion };
}
async function observe({ params, method, request, response, status }) {
  if (params.extensionId) {
    assert.equal(params.extensionId, "pi-page-title");
    assert.equal(status, 200);
    const input = await request.json();
    if (input.type === "panel_load") {
      loads++;
      assert.ok(!input.draft);
    } else assert.deepEqual(Object.keys(input.draft.fields), ["title"]);
    const { data } = await response.json();
    assert.ok(!data.patch);
    if (input.type === "panel_load" && expected) assert.ok(!JSON.stringify(data.blocks).includes(expected));
    trace(input.type);
  } else if (params.id && method === "PUT") {
    const body = await request.json();
    assert.ok(body.skipRevision && !body.status && body.data.title === expected);
    assert.equal(status, 200);
    saves++;
    trace("author autosave");
  }
}

await withStore(turn, async ({ runtime }) => {
  const browser = await chromium.launch({ args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
  const open = async () => {
    const page = await browser.newPage({ viewport: { width: 1366, height: 1040 }, hasTouch: true });
    page.setDefaultTimeout(8000);
    await attach(page, files, runtime, editor, observe);
    await page.goto(`https://merchant.test/_emdash/admin/content/pages/${spring.id}`);
    await panel(page).press("Enter");
    return page;
  };
  async function shot(page, name, focus) {
    await focus.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await focus.scrollIntoViewIfNeeded();
    assert.ok(await focus.isEnabled());
    await page.screenshot({ path: `${output}/${name}.png`, animations: "disabled", mask: [
      page.getByText(editor.name, { exact: true }), page.getByRole("textbox", { name: /Summary/ }),
    ] });
  }
  try {
    started = performance.now();
    const page = await open();
    const title = page.getByRole("textbox", { name: "Title", exact: true });
    const ask = page.getByRole("textbox", { name: "What should change?" });
    const select = button(page, "Use current title");
    const send = button(page, "Send");
    const ack = button(page, "Acknowledge");
    const answer = page.getByText(suggestion, { exact: true });
    const check = async () => {
      assert.equal(calls, sends);
      assert.equal(await title.inputValue(), expected);
      const { item } = data(await runtime.handleContentGet("pages", spring.id));
      assert.equal(item.data.title, expected);
      assert.equal(item.data.summary, "An unselected field");
      assert.equal(item.liveRevisionId, spring.live);
      assert.deepEqual(item.liveData, spring.publications.get(spring.live));
    };
    await select.waitFor();
    assert.equal(await title.inputValue(), titles.saved);
    expected = titles.typing;
    started = performance.now();
    await title.fill(expected);
    await select.press("Enter");
    await ask.fill(instruction);
    assert.equal(await ask.inputValue(), instruction);
    await shot(page, "typed", send);
    await page.getByText(/If the title changed/).waitFor();
    assert.equal(saves, 1);
    assert.equal(await ask.inputValue(), instruction);
    await shot(page, "retained", send);
    await button(page, "Discard").tap();
    await page.getByText("Discarded", { exact: true }).waitFor();
    assert.equal(await ask.count(), 0);
    await check();

    for (uncertain of [false, true]) {
      for (const race of [true, false]) {
        const name = `${uncertain ? "unknown" : "success"}-${race ? "autosave" : "stable"}`;
        const before = { saves, loads };
        started = performance.now();
        if (race) {
          expected = uncertain ? "Spring afternoons in the city" : "An evening of Spring in the city";
          await title.fill(expected);
          await select.tap();
        } else await select.press("Enter");
        assert.notEqual(await ask.inputValue(), instruction);
        await ask.fill(instruction);
        sends++;
        if (race) await send.press("Enter");
        else await send.tap();
        // The sending panel queues loads behind Send. A second panel can
        // observe pending, but cannot dismiss it or start a second request.
        let other;
        if (!race) {
          other = await open();
          await other.getByText(/Request pending/).waitFor();
          await other.reload();
          await panel(other).press("Enter");
          await other.getByText(/Request pending/).waitFor();
          const refresh = button(other, "Check status");
          assert.equal(await button(other, "Use current title").count(), 0);
          await shot(other, `${name}-pending`, refresh);
          await refresh.tap();
        }
        const notice = uncertain ? /may have received/ : race ? /out of date/ : /Request completed/;
        if (race) await page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/pi-page-title") && r.request().postDataJSON().type === "panel_load");
        if (race || uncertain) {
          await page.getByText(notice).waitFor();
          assert.equal(await answer.count(), 0);
          await shot(page, name, ack);
        } else {
          await answer.waitFor();
          await shot(page, name, button(page, "Discard"));
        }
        assert.deepEqual(lastPrompt, { title: expected, instruction });
        assert.equal(saves, before.saves + Number(race));
        assert.ok(loads > before.loads);
        await check();
        if (other) {
          await button(other, "Check status").press("Enter");
          await other.getByText(notice).waitFor();
          await other.close();
        }
        await page.reload();
        await panel(page).tap();
        await page.getByText(notice).waitFor();
        assert.equal(await answer.count() + await send.count() + await select.count(), 0);
        await shot(page, `${name}-reload`, ack);
        if (race) await ack.tap();
        else await ack.press("Enter");
        await select.waitFor();
        await check();
        trace(name);
      }
    }
    assert.deepEqual({ sends, calls, saves }, { sends: 4, calls: 4, saves: 3 });
  } finally { await browser.close(); }
}, { offlineEditor: true, beforeInstall: async runtime => { spring = await seed(runtime); } });
