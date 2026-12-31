import assert from "node:assert/strict";
import { n as SchemaRegistry } from "../node_modules/emdash/dist/registry-Dg5xaqhx.mjs";
import { Role } from "@emdash-cms/auth";
import { build } from "vite";

export const editor = { id: "merchant", name: "Spring editor", email: "editor@example.test", role: Role.EDITOR,
  createdAt: new Date(), data: { welcomeDismissed: true } };
export const rival = { ...editor, id: "other", name: "Second editor", email: "other@example.test" };
export const slug = "spring-issue";
export const titles = { pin: "Spring: First Light", live: "Spring: Second Light", saved: "Spring: Studio proof",
  typing: "An invitation to see Spring in the city", suggestion: "Spring in the city" };

export async function collection(runtime, key, singular) {
  const schema = new SchemaRegistry(runtime.db);
  await schema.createCollection({ slug: key, label: singular + "s", labelSingular: singular, supports: ["drafts", "revisions"] });
  await schema.createField(key, { slug: "title", label: "Title", type: "string", required: true });
  await schema.createField(key, { slug: "summary", label: "Summary", type: "string", translatable: true });
  await schema.updateCollection(key, { titleField: "title" });
}
export function data(response) {
  assert.ok(response.success, response.error?.code);
  return response.data;
}
export async function seed(runtime, onFirstPublication) {
  await runtime.db.insertInto("users").values([editor, rival].map(({ id, name, email, role }) =>
    ({ id, name, email, role, email_verified: 1 }))).execute();
  await collection(runtime, "pages", "Page");
  const created = data(await runtime.handleContentCreate("pages", { slug, authorId: editor.id,
    data: { title: titles.pin, summary: "An unselected field" }, status: "draft" }));
  const id = created.item.id;
  const read = async () => data(await runtime.handleContentGet("pages", id));
  const change = async title => data(await runtime.handleContentUpdate("pages", id, { data: { title }, _rev: (await read())._rev }));
  const publish = async () => {
    data(await runtime.handleContentPublish("pages", id, { _rev: (await read())._rev }));
    return (await read()).item.liveRevisionId;
  };
  const pin = await publish();
  const original = data(await runtime.handleRevisionGet(pin)).item.data;
  await onFirstPublication?.({ collection: "pages", id, locale: (await read()).item.locale, revisionId: pin });
  await change(titles.live);
  const live = await publish();
  const newer = data(await runtime.handleRevisionGet(live)).item.data;
  await change(titles.saved);
  const saved = await read();
  assert.ok(pin && live && pin !== live && saved.item.draftRevisionId !== live);
  assert.ok(saved.item.data.title === titles.saved);
  return { id, pin, live, saved, publications: new Map([[pin, original], [live, newer]]) };
}

export async function assets() {
  const result = await build({ configFile: false, root: import.meta.dirname, logLevel: "silent", envFile: false,
    build: { write: false, minify: false, rolldownOptions: { input: "spring/admin.html" } } });
  return new Map(result.output.map(file => ["/" + file.fileName, file.code ?? file.source]));
}

// Bind the packaged AdminApp to local route handlers; never continue a browser request onto the network.
export async function attach(page, files, runtime, user, observe = () => {}) {
  const base = "../node_modules/emdash/dist/astro/routes/api/";
  const routes = [
    [/^manifest$/, "manifest"], [/^auth\/me$/, "auth/me"],
    [/^admin\/comments\/counts$/, "admin/comments/counts"], [/^taxonomies$/, "taxonomies/index"],
    [/^admin\/users$/, "admin/users/index"], [/^admin\/bylines$/, "admin/bylines/index"],
    [/^content\/(?<collection>\w+)\/(?<id>\w+)\/threads$/, "content/_collection_/_id_/threads/index"],
    [/^content\/(?<collection>\w+)\/(?<id>\w+)\/lock$/, "content/_collection_/_id_/lock"],
    [/^revisions\/(?<revisionId>\w+)$/, "revisions/_revisionId_/index"],
    [/^content\/(?<collection>\w+)\/(?<id>\w+)$/, "content/_collection_/_id_"],
    [/^content\/(?<collection>\w+)\/(?<id>\w+)\/plugin-extensions\/(?<pluginId>[^/]+)\/(?<kind>panel)\/(?<extensionId>[^/]+)$/,
      "content/_collection_/_id_/plugin-extensions/_pluginId_/_kind_/_extensionId_"],
  ];
  await page.route("**/*", async route => {
    const browser = route.request();
    const url = new URL(browser.url());
    if (url.origin !== "https://merchant.test") return route.abort();
    const path = url.pathname;
    if (path.startsWith("/_emdash/admin/")) return route.fulfill({ contentType: "text/html", body: files.get("/admin.html") });
    if (files.has(path)) return route.fulfill({ body: files.get(path), contentType: path.endsWith(".css") ? "text/css" : "text/javascript" });
    const key = path.replace(/^\/_emdash\/api\//, "");
    for (const [pattern, file] of routes) {
      const match = pattern.exec(key);
      if (!match) continue;
      const params = Object.fromEntries(Object.entries(match.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]));
      const method = browser.method();
      const request = new Request(url, { method, body: browser.postData(), headers: browser.headers() });
      const handler = (await import(base + file + ".mjs"))[method];
      const invoke = (emdash, req) => handler({ request: req, url, params, locals: { user: { ...user }, emdash } });
      const start = performance.now();
      const copy = request.clone();
      const response = await invoke(runtime, request);
      await observe({ params, method, start, status: response.status, request: copy, response: response.clone(),
        replay: next => invoke(next, copy.clone()) });
      return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
    }
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
  });
}

// Site-side only. The installed plugin has no MCP or draft access to Exhibitions.
export async function mcp(runtime, user, name, args, tokenScopes = ["schema:read", "content:read"]) {
  const { POST } = await import("emdash/internal/routes/api/mcp");
  const request = new Request("https://merchant.test/_emdash/api/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await POST({ request, locals: { user, emdash: runtime, tokenScopes } });
  const text = await response.text();
  const { result } = JSON.parse(text.split("\n").find(line => line.startsWith("data:"))?.slice(5) ?? text);
  if (result?.isError || !result) return null;
  return JSON.parse(result.content[0].text);
}
