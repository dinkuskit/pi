// One selected resource, one simulated session. Not an EmDash server or plugin.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";

const id = "note-1", title = "Morning light";
// Native EmDash names for the unscoped studio-notes slug.
const read = "studio-notes__read_note", propose = "studio-notes__propose_title";
const fail = (status) => { throw Object.assign(Error(), { status }); };

export async function start({ principal, request, confirm, providerVersion }) {
  // Pin the same Studio Notes build as the owner callback, not a browser or tool claim.
  const version = providerVersion();
  if (typeof version !== "string" || !version.trim()) throw Error("Missing Studio Notes version");
  const { actor, site } = principal() ?? {};
  const html = await readFile(new URL("./index.html", import.meta.url));
  let step;
  function deny(status) {
    // Restoring a previous session or build must not revive a pending decision.
    if (step?.phase === "owner" || step?.phase === "review") step = undefined;
    fail(status);
  }
  function identity(edit = false) {
    const user = principal();
    if (!actor || !site || user?.actor !== actor || user.site !== site) deny(403);
    if ((edit || step?.phase === "owner") && user.canEdit !== true) deny(403);
    if (providerVersion() !== version) deny(412);
    return { actor, site };
  }
  async function call(name, args) {
    const { tools } = await request(identity(), "tools/list", {});
    if (!tools.some(tool => tool.name === name)) deny(403);
    const result = await request(identity(), "tools/call", { name, arguments: args });
    identity();
    if (result.isError) fail(409);
    const data = result.structuredContent ?? JSON.parse(result.content[0].text);
    if (data.id !== id || typeof data.revision !== "string" || !data.revision || typeof data.title !== "string") fail(409);
    return data;
  }

  function show(phase, note) {
    step = { phase, revision: note.revision, current: note.title, key: randomUUID() };
  }
  async function operate(op, key) {
    if (op === "confirm" || op === "handoff") identity(true);
    const note = await call(read, { id });
    if (!step) show("ready", note);
    if (step.revision !== note.revision || step.current !== note.title) {
      // An observed change alone cannot tell us who made it.
      show(step.phase === "unknown" ? "unknown" : "stale", note);
    }
    const { phase, revision } = step;
    if (op === "status") return { actor, site, version, id, title, ...step };
    if (key !== step.key) fail(409);
    if (phase === "review" && op === "dismiss") return show("dismissed", note);
    if (phase === "review" && op === "handoff") {
      identity(true);
      return show("owner", note);
    }
    if (phase === "owner" && op === "cancel") return show("cancelled", note);
    if (phase === "owner" && op === "confirm") {
      // Consume before I/O. The owner must recheck authority, build and revision
      // at the write and return its observed draft, never the proposed change.
      const editor = identity(true);
      show("unknown", note);
      const saved = await confirm(editor, { action: "draft-title", id, revision, title });
      if (saved?.id !== id || saved.title !== title || saved.revision === revision) fail(409);
      const observed = await call(read, { id });
      if (observed.revision !== saved.revision || observed.title !== title) fail(409);
      return show("saved", observed);
    }
    if (["review", "owner", "unknown"].includes(phase)) fail(409);
    if (op === "ask") return show("answer", note);
    if (op !== "suggest" || note.title === title) fail(409);
    const suggestion = await call(propose, { id, revision, title });
    if (suggestion.revision !== revision || suggestion.title !== title || suggestion.previousTitle !== note.title) fail(409);
    show("review", note);
  }

  let busy = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    const end = (status, body, type = "application/json") => res.writeHead(status, { "Content-Type": type }).end(body);
    if (req.headers.host !== new URL(origin).host) return end(403);
    if (req.method === "GET" && req.url === "/") return end(200, html, "text/html; charset=utf-8");
    const status = req.method === "GET" && req.url === "/status";
    // Buttons send only the operation and a single-use step key, never tool input.
    const action = req.method === "POST" && req.headers.origin === origin && req.url !== "/status" &&
      !req.headers["transfer-encoding"] && req.headers["content-length"] === "0";
    if (!status && !action) return end(403);
    if (busy) return end(409);
    busy = true;
    try {
      const view = await operate(req.url.slice(1), req.headers["x-step"]);
      end(status ? 200 : 204, JSON.stringify(view));
    } catch (error) {
      end([403, 409, 412].includes(error?.status) ? error.status : 500);
    } finally {
      busy = false;
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => server.close() };
}
