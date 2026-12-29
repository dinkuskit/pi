import assert from "node:assert/strict";
import { editor, mcp, titles } from "./site.mjs";

// Disposable host experiment, NOT a Registry extension or a supported editor event.
// Keep the native annotation as a hint in the renderer's closure. Never read the
// displayed text, infer a field, or pass a preview value to the sandbox.
export async function previewProbe(browser, runtime, spring, output) {
  const { createEditable } = await import("emdash");
  const page = await browser.newPage({ hasTouch: true });
  await page.route("**/*", route => route.abort());
  const annotation = createEditable("pages", spring.id).title;
  const hint = JSON.parse(annotation["data-emdash-ref"]);
  const schema = await mcp(runtime, editor, "schema_get_collection", { slug: "pages" });
  const locale = spring.saved.item.locale;
  const resolve = async (candidate, actor) => {
    if (candidate?.collection !== "pages" || candidate.id !== spring.id || candidate.field !== "title") return false;
    const current = await mcp(runtime, actor, "schema_get_collection", { slug: candidate.collection });
    if (!current?.id || current.id !== schema.id || current.titleField !== candidate.field ||
        !current.fields.some(f => f.slug === candidate.field && f.type === "string")) return false;
    const saved = await mcp(runtime, actor, "content_get", { collection: candidate.collection, id: candidate.id, locale });
    return Boolean(saved?._rev && saved.item.id === candidate.id && saved.item.locale === locale &&
      saved.item.liveRevisionId === spring.live && saved.item.draftRevisionId !== spring.saved.item.draftRevisionId);
  };
  assert.equal(await resolve({ ...hint, field: undefined }, editor), false);
  assert.equal(await resolve({ ...hint, collection: "exhibitions" }, editor), false);
  assert.equal(await resolve(hint, { ...editor, role: 10 }), false);
  let resolutions = 0;
  await page.exposeFunction("checkHint", async candidate => {
    if (!await resolve(candidate, editor)) return false;
    resolutions++;
    return true;
  });
  await page.setContent(`<main><p>Local preview experiment · published Page</p><h1 tabindex="0"></h1>
    <button>Change this…</button> <output></output></main>`);
  await page.evaluate(({ annotation, hint, publicTitle }) => {
    const heading = document.querySelector("h1");
    heading.textContent = publicTitle;
    heading.setAttribute("data-emdash-ref", annotation["data-emdash-ref"]);
    const request = async event => {
      event.preventDefault();
      const ok = await window.checkHint(hint);
      document.querySelector("output").textContent = ok ? "Open the Page editor and choose Title there." : "Unavailable";
    };
    heading.addEventListener("contextmenu", request);
    heading.addEventListener("keydown", event => { if (event.shiftKey && event.key === "F10") request(event); });
    document.querySelector("button").addEventListener("click", request);
  }, { annotation, hint, publicTitle: titles.live });
  const heading = page.getByRole("heading");
  for (const run of [() => heading.click({ button: "right" }), () => heading.press("Shift+F10"), () => page.getByRole("button").tap()]) {
    const before = resolutions;
    await run();
    await page.waitForFunction(() => document.querySelector("output").textContent.startsWith("Open"), null, { timeout: 3000 });
    assert.equal(resolutions, before + 1);
    await page.screenshot({ path: `${output}/preview-${resolutions}.png` });
    await page.evaluate(() => { document.querySelector("output").textContent = ""; });
  }
  await page.close();
  return resolutions;
}
