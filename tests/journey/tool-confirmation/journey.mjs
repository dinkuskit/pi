// From repo root: node tests/journey/tool-confirmation/journey.mjs [ignored-output-dir]
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { start } from "./fixture.mjs";

const out = process.argv[2] ?? "runs/tool-confirmation";
await mkdir(out, { recursive: true });

// Synthetic in-process tools + independent conditional owner write. No model or plugin.
function double() {
  const identity = { actor: "Editor A", site: "Studio demo" };
  let note = { id: "note-1", revision: "r1", title: "First light" };
  const calls = [];
  const fixture = {
    calls,
    user: { ...identity, canEdit: true },
    principal: () => fixture.user,
    current: () => note,
    advance: () => { note = { ...note, revision: "r2", title: "Early light" }; },
    request(who, method, params) {
      assert.deepEqual(who, identity);
      const names = ["studio-notes__read_note", "studio-notes__propose_title"];
      if (method === "tools/list") return { tools: names.map(name => ({ name })) };
      assert.equal(method, "tools/call");
      const { name, arguments: args } = params;
      if (name === names[0]) {
        assert.deepEqual(args, { id: note.id });
        calls.push("read");
        return { content: [{ type: "text", text: JSON.stringify(note) }] };
      }
      assert.equal(name, names[1]);
      assert.deepEqual(args, { ...note, title: "Morning light" });
      calls.push("propose");
      return { structuredContent: args };
    },
    confirm(who, change) {
      // Recheck at the actual write, with no await between comparison and update.
      assert.deepEqual(who, identity);
      assert.deepEqual(fixture.user, { ...identity, canEdit: true });
      assert.deepEqual(change, { ...note, action: "draft-title", title: "Morning light" });
      calls.push("owner write");
      note = { ...note, revision: "r2", title: change.title };
      return note;
    },
  };
  return fixture;
}

let browser = await chromium.launch();
async function exercise(stale) {
  const site = double();
  const { origin, close } = await start(site);
  let page;
  const open = async () => {
    page = await browser.newPage({ viewport: { width: 1100, height: 650 }, serviceWorkers: "block" });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
  };
  const shot = name => page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
  const button = name => page.getByRole("button", { name, exact: true });
  const heading = text => expect(page.locator("h2")).toHaveText(text);
  const click = async (name, text) => {
    await button(name).click();
    await heading(text);
  };
  const key = async () => (await (await page.request.get(origin + "/status")).json()).key;
  async function reject(op, step, expected, data) {
    const r = await page.request.post(`${origin}/${op}`, { headers: { origin, "X-Step": step }, data });
    assert.equal(r.status(), expected, op);
  }
  try {
    await open();
    await click("What’s the title?", "What’s the title?");
    await expect(page.locator("#message")).toContainText("First light");
    assert.ok(site.calls.every(call => call === "read"));
    await click("Suggest a title", "Review suggestion");
    await expect(button("Confirm draft title")).toHaveCount(0);
    const review = await key();
    await reject("confirm", review, 409);
    await expect(page.locator("#message")).toContainText("Nothing saved");
    if (!stale) await shot("review");
    await click("Dismiss", "Suggestion dismissed");
    await reject("handoff", review, 409);
    await click("Suggest a title", "Review suggestion");
    await click("Open Studio Notes", "Change draft title?");
    await expect(page.locator("#change")).toHaveText("First light → Morning light");
    if (!stale) await shot("confirmation");
    const ticket = await key();
    if (stale) {
      site.advance();
      const response = page.waitForResponse(origin + "/confirm");
      await click("Confirm draft title", "Revision changed");
      assert.equal((await response).status(), 409);
      await expect(page.locator("h1")).toHaveText("Early light");
      await reject("confirm", ticket, 409);
      await shot("stale");
      assert.ok(!site.calls.includes("owner write"));
      return;
    }
    await click("Cancel", "Change cancelled");
    await reject("confirm", ticket, 409);
    await shot("cancel");
    await click("Suggest a title", "Review suggestion");
    await click("Open Studio Notes", "Change draft title?");
    const active = await key();
    await reject("confirm", ticket, 409);
    await reject("confirm", active, 403, { actor: "Editor A", id: "note-2", revision: "r9" });
    await reject("publish", active, 409);
    const editor = site.user;
    for (const user of [null, { ...editor, actor: "Editor B" }, { ...editor, site: "Other" }, { ...editor, canEdit: false }]) {
      site.user = user;
      assert.equal((await page.request.get(origin + "/status")).status(), 403);
      await reject("confirm", active, 403);
    }
    site.user = editor;
    assert.equal(site.calls.filter(call => call === "propose").length, 3);
    assert.equal(site.current().title, "First light");
    assert.ok(!site.calls.includes("owner write"));
    // Let the server finish, then discard the response, not the request.
    let responseStatus;
    await page.route(origin + "/confirm", async route => {
      responseStatus = (await route.fetch()).status();
      await route.abort();
    });
    await button("Confirm draft title").click();
    await expect(page.getByRole("alert")).toContainText("No confirmed response");
    assert.equal(responseStatus, 204);
    await shot("lost-response");
    await browser.close();
    browser = await chromium.launch();
    await open();
    await heading("Draft title saved");
    await expect(page.locator("h1")).toHaveText("Morning light");
    await expect(page.locator("#resource")).toContainText("r2");
    await expect(button("Confirm draft title")).toHaveCount(0);
    await shot("recovery");
    assert.deepEqual(site.calls.slice(-2), ["owner write", "read"]);
    await reject("confirm", active, 409);
    assert.equal(site.calls.filter(call => call === "owner write").length, 1);
  } finally {
    await page?.close();
    close();
  }
}
try {
  await exercise(false);
  console.log("PASS read, review, dismiss, owner handoff, cancellation, identity, replay, lost response, browser restart; one draft write");
  await exercise(true);
  console.log("PASS stale revision rejected; no draft write");
} finally {
  await browser.close();
}
