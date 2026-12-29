// One selected resource, one simulated session. Not an EmDash server or plugin.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";

const id = "note-1", title = "Morning light";
// Native EmDash names for the unscoped studio-notes slug.
const read = "studio-notes__read_note", propose = "studio-notes__propose_title";
const fail = (status) => { throw Object.assign(Error(), { status }); };

export async function start({ principal, request, confirm }) {
  const html = await readFile(new URL("./index.html", import.meta.url));
  // Pin this session to a server-selected actor/site, not to a browser claim.
  const { actor, site } = principal() ?? {};
  function identity(edit = false) {
    const user = principal();
    if (!actor || !site || user?.actor !== actor || user.site !== site || (edit && user.canEdit !== true)) fail(403);
    return { actor, site };
  }
  async function call(name, args) {
    const { tools } = await request(identity(), "tools/list", {});
    if (!tools.some(tool => tool.name === name)) fail(403);
    const result = await request(identity(), "tools/call", { name, arguments: args });
    if (result.isError) fail(409);
    const data = result.structuredContent ?? JSON.parse(result.content[0].text);
    if (data.id !== id || typeof data.revision !== "string" || !data.revision || typeof data.title !== "string") fail(409);
    return data;
  }

  let step;
  function show(phase, note) {
    step = { phase, revision: note.revision, current: note.title, key: randomUUID() };
  }
  async function operate(op, key) {
    const note = await call(read, { id });
    identity();
    if (!step) show("ready", note);
    if (step.revision !== note.revision || step.current !== note.title) show("stale", note);
    const { phase, revision } = step;
    if (op === "status") {
      if (phase === "owner") identity(true);
      return { actor, site, id, title, ...step };
    }
    if (key !== step.key) fail(409);
    if (phase === "review" && op === "dismiss") return show("dismissed", note);
    if (phase === "review" && op === "handoff") {
      identity(true);
      return show("owner", note);
    }
    if (phase === "owner" && op === "cancel") return show("cancelled", note);
    if (phase === "owner" && op === "confirm") {
      // The owner's conditional write, never an MCP tool. Consume before awaiting I/O.
      const editor = identity(true);
      show("unknown", note);
      const saved = await confirm(editor, { action: "draft-title", id, revision, title });
      if (saved?.id !== id || saved.title !== title || !saved.revision || saved.revision === revision) fail(409);
      return show("saved", saved);
    }
    if (["review", "owner", "unknown"].includes(phase)) fail(409);
    if (op === "ask") return show("answer", note);
    if (op !== "suggest" || note.title === title) fail(409);
    const suggestion = await call(propose, { id, revision, title });
    identity();
    if (suggestion.revision !== revision || suggestion.title !== title) fail(409);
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
      end(error.status === 403 ? 403 : error.status === 409 ? 409 : 500);
    } finally {
      busy = false;
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => server.close() };
}
