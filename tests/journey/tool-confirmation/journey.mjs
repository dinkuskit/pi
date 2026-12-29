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
  const version = "1.0.0";
  let note = { id: "note-1", revision: "r1", title: "First light" };
  const calls = [];
  const fixture = {
    calls,
    version,
    providerVersion: () => fixture.version,
    user: { ...identity, canEdit: true },
    principal: () => fixture.user,
    current: () => ({ ...note }),
    advance: (title = "Early light") => { note = { ...note, revision: "r2", title }; },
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
      return { structuredContent: { ...args, previousTitle: fixture.previousTitle ?? note.title } };
    },
    confirm(who, change) {
      // Recheck at the actual write, with no await between comparison and update.
      assert.deepEqual(who, identity);
      assert.deepEqual(fixture.user, { ...identity, canEdit: true });
      assert.equal(fixture.providerVersion(), version);
      assert.deepEqual(change, { ...note, action: "draft-title", title: "Morning light" });
      calls.push("owner write");
      fixture.advance(change.title);
      return fixture.current();
    },
  };
  return fixture;
}

let browser = await chromium.launch();
async function exercise(label, test) {
  const site = double();
  const { origin, close } = await start({
    ...site,
    confirm(who, change) {
      site.calls.push("confirm");
      return site.confirm(who, change);
    },
  });
  let page;
  async function open() {
    page = await browser.newPage({ viewport: { width: 1100, height: 650 }, serviceWorkers: "block" });
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    return page;
  }
  const shot = name => page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
  const button = name => page.getByRole("button", { name, exact: true });
  const heading = text => expect(page.locator("h2")).toHaveText(text);
  async function click(name, text) {
    await button(name).click();
    await heading(text);
  }
  const status = () => page.request.get(origin + "/status");
  async function key() {
    const response = await status();
    assert.equal(response.status(), 200);
    return (await response.json()).key;
  }
  async function review() {
    await click("Suggest a title", "Review suggestion");
    await click("Open Studio Notes", "Change draft title?");
    await expect(page.locator("#change")).toHaveText("First light → Morning light");
    await expect(page.locator("#message")).toContainText(`Studio Notes ${site.version}`);
    return key();
  }
  async function reject(op, step, expected, data) {
    const r = await page.request.post(`${origin}/${op}`, { headers: { origin, "X-Step": step }, data });
    assert.equal(r.status(), expected, op);
  }
  try {
    await open();
    await test({ site, page, origin, open, shot, button, heading, click, status, key, review, reject });
    console.log(`PASS ${label}`);
  } finally {
    await page?.close();
    close();
  }
}

try {
  await exercise("a proposal for a different previous title cannot reach owner review", async ({ site, key, reject }) => {
    site.previousTitle = "Another title";
    const ticket = await key();
    await reject("suggest", ticket, 409);
    await reject("handoff", ticket, 409);
    assert.equal(site.calls.includes("confirm"), false);
  });

  await exercise("read, private preview, dismiss and ordinary cancel; no owner call", async ({ site, page, click, button, shot, key, review, reject }) => {
    await click("What’s the title?", "What’s the title?");
    await expect(page.locator("#message")).toContainText("First light");
    assert.ok(site.calls.every(call => call === "read"));
    await click("Suggest a title", "Review suggestion");
    await expect(button("Confirm draft title")).toHaveCount(0);
    await expect(page.locator("#message")).toContainText("Nothing saved or shared");
    await expect(page.locator("h1")).toHaveText("First light");
    const preview = await key();
    await reject("confirm", preview, 409);
    await shot("review");
    await click("Dismiss", "Suggestion dismissed");
    await reject("handoff", preview, 409);
    const ticket = await review();
    await shot("confirmation");
    await click("Cancel", "Change cancelled");
    await expect(page.locator("h1")).toHaveText("First light");
    await expect(button("Confirm draft title")).toHaveCount(0);
    await reject("confirm", ticket, 409);
    await shot("cancel");
    await review();
    await reject("confirm", ticket, 409);
    assert.equal(site.calls.filter(call => call === "propose").length, 3);
    assert.ok(!site.calls.includes("confirm"));
  });

  await exercise("stale revision rejected", async ({ site, page, origin, click, shot, review, reject }) => {
    const ticket = await review();
    site.advance();
    const response = page.waitForResponse(origin + "/confirm");
    await click("Confirm draft title", "Revision changed");
    assert.equal((await response).status(), 409);
    await expect(page.locator("h1")).toHaveText("Early light");
    await reject("confirm", ticket, 409);
    await shot("stale");
    assert.ok(!site.calls.includes("confirm"));
  });

  await exercise("provider changed after review; rollback cannot revive approval", async ({ site, page, origin, review, button, reject, shot }) => {
    const ticket = await review();
    const version = site.version;
    site.version = "1.0.1";
    const response = page.waitForResponse(origin + "/confirm");
    await button("Confirm draft title").click();
    await expect(page.getByRole("alert")).toContainText("version changed");
    assert.equal((await response).status(), 412);
    await shot("provider-changed");
    site.version = version;
    await reject("confirm", ticket, 409);
    assert.ok(!site.calls.includes("confirm"));
  });

  await exercise("identity, edit loss and restored-rights replay denied", async ({ site, page, review, status, reject }) => {
    const editor = site.user;
    for (const user of [null, { ...editor, actor: "Editor B" }, { ...editor, site: "Other" }, { ...editor, canEdit: false }]) {
      const ticket = await review();
      site.user = user;
      assert.equal((await status()).status(), 403);
      await reject("confirm", ticket, 403);
      site.user = editor;
      await reject("confirm", ticket, 409);
      await page.reload();
    }
    const ticket = await review();
    site.user = { ...editor, canEdit: false };
    await reject("confirm", ticket, 403); // No intervening status check.
    site.user = editor;
    await reject("confirm", ticket, 409);
    assert.ok(!site.calls.includes("confirm"));
  });

  for (const outcome of ["owner-timeout", "other-editor", "missing-receipt", "unverified-receipt"]) {
    await exercise(`${outcome}: fresh state without attribution or retry`, async ({ site, page, button, heading, review, reject, shot }) => {
      const ticket = await review();
      const write = site.confirm;
      site.confirm = (who, change) => {
        if (outcome === "unverified-receipt") return { ...site.current(), revision: "r2", title: change.title };
        if (outcome === "other-editor") site.advance(change.title);
        else write(who, change);
        if (outcome === "missing-receipt") return;
        throw Error("No owner response");
      };
      await button("Confirm draft title").click();
      if (outcome === "owner-timeout" || outcome === "other-editor") {
        await expect(page.getByRole("alert")).toContainText("No confirmed response");
        await page.getByRole("link", { name: "Check status" }).click();
      }
      await heading("Outcome unknown");
      const unchanged = outcome === "unverified-receipt";
      await expect(page.locator("h1")).toHaveText(unchanged ? "First light" : "Morning light");
      await expect(page.locator("#resource")).toContainText(unchanged ? "r1" : "r2");
      await expect(page.locator("#message")).toContainText("can’t verify");
      await expect(page.getByRole("button")).toHaveCount(0);
      assert.equal(site.calls.at(-1), "read");
      await shot(outcome);
      await reject("confirm", ticket, 409);
      assert.equal(site.calls.filter(call => call === "confirm").length, 1);
      assert.equal(site.calls.includes("owner write"), outcome === "owner-timeout" || outcome === "missing-receipt");
    });
  }

  await exercise("verified write, dropped HTTP response, browser restart and replay", async ({ site, page, origin, open, review, reject, button, heading, shot }) => {
    const ticket = await review();
    await reject("confirm", ticket, 403, { actor: "Editor A", id: "note-2", revision: "r9" });
    await reject("publish", ticket, 409);
    assert.equal(site.current().title, "First light");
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
    const restarted = await open();
    await heading("Draft title saved");
    await expect(restarted.locator("h1")).toHaveText("Morning light");
    await expect(restarted.locator("#resource")).toContainText("r2");
    await expect(button("Confirm draft title")).toHaveCount(0);
    await shot("recovery");
    assert.deepEqual(site.calls.slice(-3), ["owner write", "read", "read"]);
    await reject("confirm", ticket, 409);
    assert.equal(site.calls.filter(call => call === "confirm").length, 1);
  });
} finally {
  await browser.close();
}
