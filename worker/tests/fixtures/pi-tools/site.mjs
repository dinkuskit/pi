import { registerHooks } from "node:module";
import { Role } from "@emdash-cms/auth";
import { createDialect } from "emdash/db/sqlite";
import { adaptSandboxEntry } from "emdash/internal/plugins/adapt-sandbox-entry";
import { pluginId, studioNotes } from "./studio-notes.mjs";

// Supply Astro build-time bindings only while importing the stock Node modules.
const virtual = new Map([
  ["virtual:emdash/build", "export const devServer = false"],
  ["virtual:emdash/config", "export default { mcp: true }"],
]);
const hooks = registerHooks({
  load(url, context, next) {
    const module = next(url, context);
    if (!url.includes("/node_modules/emdash/dist/") || module.format !== "module") return module;
    return { ...module, source: `import.meta.env = { DEV: false, PROD: true, MODE: "test" };\n${module.source}` };
  },
  resolve(specifier, context, next) {
    const source = virtual.get(specifier);
    if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    return next(specifier, context);
  },
});
const [runtime, mcp, consent, enable, disable] = await Promise.all([
  import("emdash/internal/plugin-test-runtime"),
  import("emdash/internal/routes/api/mcp"),
  import("emdash/internal/routes/api/admin/plugins/_id_/mcp"),
  import("emdash/internal/routes/api/admin/plugins/_id_/enable"),
  import("emdash/internal/routes/api/admin/plugins/_id_/disable"),
]).finally(() => hooks.deregister());

const origin = "http://127.0.0.1";
export async function createStudioSite({ plugins = [] } = {}) {
  const studio = studioNotes();
  // EmDash keys its SQLite connection cache by entrypoint. Reconfigure this
  // site on the same in-memory DB; never share a DB between fixture sites.
  const database = { type: "sqlite", entrypoint: crypto.randomUUID(), config: { url: ":memory:" } };
  const site = { name: "Local fixture", url: origin, locale: "en" };
  async function boot(extra = []) {
    return runtime.EmDashRuntime.create({
      config: { database, site, mcp: true }, siteInfo: site, plugins: [...plugins, ...extra], createDialect,
      migrationMode: "auto", sandboxEnabled: false, sandboxBypassed: true, sandboxedPluginEntries: [],
      createStorage: null, createScheduler: null, createRoomHost: null, createSandboxRunner: null,
    });
  }
  let emdash = await boot();
  async function admin(handler, request) {
    const locals = { emdash, user: { id: "fixture-owner", role: Role.ADMIN } };
    const response = await handler({ params: { id: pluginId }, locals, request });
    if (!response.ok) throw new Error(await response.text());
  }

  // Stub only the middleware identity. Stock MCP enforces the scopes/role.
  function forIdentity({ scopes = [], role = "EDITOR" } = {}) {
    if (typeof Role[role] !== "number") throw new Error("Unknown fixture role");
    const user = { id: "fixture-reader", role: Role[role], createdAt: new Date(0) };
    const tokenScopes = [...scopes];
    let sequence = 0;
    async function rpc(method, params) {
      const id = ++sequence;
      const request = new Request(`${origin}/_emdash/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      const response = await mcp.POST({ request, locals: { emdash, user, tokenScopes } });
      if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
      const text = await response.text();
      const message = JSON.parse(text.split("\n").findLast(line => line.startsWith("data:"))?.slice(5) ?? text);
      if (message.error) throw new Error(message.error.message);
      if (message.id !== id) throw new Error("Wrong response id");
      return message.result;
    }
    return {
      list: (params = {}) => rpc("tools/list", params),
      call: (name, args) => rpc("tools/call", { name, arguments: args }),
    };
  }

  return {
    forIdentity,
    async install(options) {
      const plugin = adaptSandboxEntry(studio.definition, studio.descriptor(options));
      emdash = await boot([plugin]);
    },
    async remove() { emdash = await boot(); },
    consent: (enabled) => admin(consent.PUT, new Request(`${origin}/_emdash/api/admin/plugins/${pluginId}/mcp`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
    })),
    setEnabled: (enabled) => admin(enabled ? enable.POST : disable.POST),
    confirmTitle: studio.confirmTitle,
    audit: () => emdash.db.selectFrom("audit_logs").select(["resource_id", "status"])
      .where("resource_type", "=", "plugin_mcp_tool").execute(),
    close: () => emdash.db.destroy(),
  };
}
